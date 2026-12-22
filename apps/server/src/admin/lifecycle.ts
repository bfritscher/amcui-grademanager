import fs from 'fs-extra';
import type {RequestHandler} from 'express';
import {AdminError, AdminStore} from './store.js';
import {projectPath} from '../security/paths.js';
import {asyncHandler} from '../security/login.js';
import {readArchive} from './disk.js';

export class ProjectLifecycle {
  private operations = new Map<string, number>();
  constructor(
    readonly store: AdminStore,
    readonly root: string,
  ) {}
  private listeners = new Set<(project: string) => void>();
  onChange(listener: (project: string) => void) {
    this.listeners.add(listener);
  }
  changed(project: string) {
    this.listeners.forEach((listener) => listener(project));
  }
  async status(project: string) {
    const status = await this.store.redis.HGETALL(
      'project:' + project + ':status',
    );
    const archive = await readArchive(this.root, project);
    if (archive) status.archived = String(archive.archivedAt);
    return status;
  }
  async state(project: string): Promise<'active' | 'archiving' | 'archived'> {
    projectPath(this.root, project);
    const status = await this.status(project);
    if (status.archiving === '1') return 'archiving';
    if (
      status.archived ||
      (await fs.pathExists(projectPath(this.root, project, 'archive.json')))
    )
      return 'archived';
    return 'active';
  }
  begin(project: string) {
    this.operations.set(project, (this.operations.get(project) || 0) + 1);
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.operations.set(
          project,
          Math.max(0, (this.operations.get(project) || 1) - 1),
        );
      }
    };
  }
  async writable(project: string) {
    if ((await this.state(project)) !== 'active')
      throw new AdminError('Project is archived or being archived', 409);
  }
  async operation<T>(
    projects: string[],
    write: boolean,
    run: () => Promise<T>,
  ): Promise<T> {
    const unique = [...new Set(projects)];
    // Reserve leases before asynchronous state checks so archiving can drain them.
    const releases = unique.map((project) => this.begin(project));
    try {
      for (const project of unique) {
        const state = await this.state(project);
        if (state === 'archiving' || (write && state === 'archived'))
          throw new AdminError('Project is archived or being archived', 409);
      }
      return await run();
    } finally {
      releases.forEach((release) => release());
    }
  }
  middleware: RequestHandler = asyncHandler(async (req, res, next) => {
    const project = req.params.project;
    // These collection routes do not address a project.
    if (['list', 'recent', 'create'].includes(project)) {
      next();
      return;
    }
    projectPath(this.root, project);
    // Control/status requests must remain available while the worker drains work.
    if (
      req.method === 'GET' &&
      ['/archive/status', '/options'].includes(req.path)
    ) {
      next();
      return;
    }
    const releases = [this.begin(project)];
    const release = () => releases.forEach((done) => done());
    // A client disconnect does not mean its asynchronous disk mutation stopped.
    // Keep the lease until the handler ends its response, even on a closed socket.
    const end = res.end;
    res.end = function (this: typeof res, ...args: any[]) {
      release();
      return end.apply(this, args as any);
    } as typeof res.end;
    res.once('finish', release);
    const state = await this.state(project);
    res.locals.projectReadOnly = state !== 'active';
    const copy =
      req.method === 'POST' &&
      /^\/copy\/(project|content|graphics|codes)$/.test(req.path);
    const read =
      req.method === 'GET' &&
      ([
        '/csv',
        '/scores',
        '/stats',
        '/gradefiles',
        '/dbversions',
        '/zip/pdf',
        '/zip/annotate',
        '/merged/all',
        '/merged/firstpage',
      ].includes(req.path) ||
        /^\/annotated\/\d+\/\d+$/.test(req.path) ||
        req.path === '/static/data.json' ||
        /^\/static\/src\//.test(req.path) ||
        (req.path.startsWith('/static/') &&
          !!(await readArchive(this.root, project))?.files.some(
            (file) => file.filename === req.path.slice('/static/'.length),
          )));
    const projectManagement =
      req.method === 'POST' && ['/rename', '/delete'].includes(req.path);
    const archiveControl =
      req.method === 'POST' &&
      ['/archive', '/archive/preview'].includes(req.path);
    if (
      state === 'archiving' ||
      (state === 'archived' &&
        !(copy || read || archiveControl || projectManagement))
    )
      throw new AdminError('Project is archived or being archived', 409);
    if (copy && req.path !== '/copy/project') {
      const destination = req.body?.destinationProjectId || req.body?.project;
      projectPath(this.root, destination);
      releases.push(this.begin(destination));
      await this.writable(destination);
    }
    next();
  });
  async drain(project: string) {
    const deadline = Date.now() + 10 * 60_000;
    while (this.operations.get(project)) {
      if (Date.now() > deadline)
        throw new AdminError(
          'Project operations did not finish; retry archiving later',
          409,
        );
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
