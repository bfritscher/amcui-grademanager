import fs from 'fs-extra';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import Papa from 'papaparse';
import {PDFDocument} from 'pdf-lib';
import {parseStringPromise} from 'xml2js';
import type {Exam} from '@amcui/exam-core';
import {projectPath} from '../security/paths.js';

const execute = promisify(execFile);
export interface DiskProject {
  name: string;
  bytes: number;
  folders: Record<string, number>;
  students: number | null;
  commits: number | null;
  measuredAt: number;
  archivedAt?: number;
  error?: string;
}
export interface ArchiveMetadata {
  version: 2;
  project: string;
  archivedAt: number;
  actor: string;
  cleanupPending: boolean;
  bytesBefore: number;
  correctionsDirectory: string;
  copies: {student: number; copy: number; filename: string}[];
  files: {filename: string; sha256: string; pages?: number}[];
}
const hash = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
async function writeJsonAtomic(filename: string, value: unknown) {
  const temporary = filename + '.tmp';
  await fs.writeJson(temporary, value);
  await fs.rename(temporary, filename);
}
export async function readArchive(
  root: string,
  project: string,
): Promise<ArchiveMetadata | null> {
  const filename = projectPath(root, project, 'archive.json');
  if (!(await fs.pathExists(filename))) return null;
  const metadata = (await fs.readJson(filename)) as ArchiveMetadata;
  if (
    metadata.version !== 2 ||
    metadata.project !== project ||
    !Array.isArray(metadata.files)
  )
    throw new Error('Invalid archive metadata');
  return metadata;
}
// Move frozen projects without recreating Yjs history.
export async function renameArchive(
  root: string,
  project: string,
  destination: string,
) {
  const source = projectPath(root, project);
  const target = projectPath(root, destination);
  const metadata = await readArchive(root, project);
  if (!metadata) throw new Error('Archive metadata is missing');
  await fs.rename(source, target);
  try {
    await writeJsonAtomic(path.join(target, 'archive.json'), {
      ...metadata,
      project: destination,
    });
  } catch (error) {
    await fs.rename(target, source);
    throw error;
  }
}

export async function verifyArchive(root: string, project: string) {
  const metadata = await readArchive(root, project);
  if (!metadata) throw new Error('Archive metadata is missing');
  for (const file of metadata.files) {
    const bytes = await fs.readFile(projectPath(root, project, file.filename));
    if (hash(bytes) !== file.sha256)
      throw new Error('Archived file checksum mismatch');
    if (
      file.pages !== undefined &&
      (await PDFDocument.load(bytes)).getPageCount() !== file.pages
    )
      throw new Error('Archived PDF page count mismatch');
  }
  return metadata;
}
export async function directoryBytes(folder: string): Promise<number> {
  let bytes = 0;
  for (const entry of await fs.readdir(folder, {withFileTypes: true})) {
    const filename = path.join(folder, entry.name);
    const stat = await fs.lstat(filename);
    if (stat.isSymbolicLink())
      throw new Error('Symbolic links require manual review');
    bytes += stat.isDirectory() ? await directoryBytes(filename) : stat.size;
  }
  return bytes;
}

export async function measureProject(
  root: string,
  name: string,
): Promise<DiskProject> {
  const folder = projectPath(root, name);
  const result: DiskProject = {
    name,
    bytes: 0,
    folders: {},
    students: null,
    commits: null,
    measuredAt: Date.now(),
  };
  for (const entry of await fs.readdir(folder, {withFileTypes: true})) {
    const filename = projectPath(root, name, entry.name);
    const stat = await fs.lstat(filename);
    const size = stat.isDirectory()
      ? await directoryBytes(filename)
      : stat.size;
    result.bytes += size;
    result.folders[entry.name] = size;
  }
  const archive = await readArchive(root, name);
  if (archive) {
    result.archivedAt = archive.archivedAt;
    result.commits = 0;
  }
  {
    const csv = path.join(folder, 'students.csv');
    if (await fs.pathExists(csv))
      result.students = Papa.parse(await fs.readFile(csv, 'utf8'), {
        header: true,
        skipEmptyLines: true,
      }).data.length;
    if (!archive && (await fs.pathExists(path.join(folder, '.git')))) {
      try {
        const {stdout} = await execute('git', ['rev-list', '--count', 'HEAD'], {
          cwd: folder,
          timeout: 30_000,
        });
        result.commits = Number(stdout.trim());
      } catch {
        result.error = 'Git history unavailable';
      }
    }
  }
  return result;
}

async function database(file: string) {
  if (!(await fs.pathExists(file)))
    throw new Error('Required AMC database is missing: ' + path.basename(file));
  // Synchronous SQLite stays inside the disk worker; Node 26 supplies its runtime.
  const db = new DatabaseSync(file, {readOnly: true});
  const all = async <T extends Record<string, any> = Record<string, any>>(
    sql: string,
  ): Promise<T[]> => db.prepare(sql).all() as T[];
  const close = async () => {
    db.close();
  };
  try {
    const check = await all('PRAGMA quick_check');
    if (check.some((row) => Object.values(row)[0] !== 'ok'))
      throw new Error(
        'AMC database integrity check failed: ' + path.basename(file),
      );
  } catch (error) {
    await close();
    throw error;
  }
  return {all, close};
}
const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";

export async function prepareArchive(
  root: string,
  project: string,
  exam: Exam,
  actor: string,
  progress: (message: string) => void = () => {},
) {
  if (await readArchive(root, project)) return verifyArchive(root, project);
  const folder = projectPath(root, project);
  const bytesBefore = await directoryBytes(folder);
  const xml = await parseStringPromise(
    await fs.readFile(projectPath(root, project, 'options.xml'), 'utf8'),
    {explicitArray: false},
  );
  const options = (xml.project || xml.projetAMC) as Record<string, string>;
  if (!options) throw new Error('Invalid project options');
  const capture = await database(
    projectPath(root, project, 'data/capture.sqlite'),
  );
  let pages: Record<string, any>[];
  let scores: Record<string, any>[];
  let annotationSourceChangedAt: number;
  try {
    for (const name of ['layout', 'association', 'scoring']) {
      const filename = projectPath(root, project, 'data/' + name + '.sqlite');
      const check = await database(filename);
      await check.close();
      await capture.all(`ATTACH DATABASE ${quote(filename)} AS ${name}`);
    }
    pages = await capture.all(
      'SELECT student,page,copy,timestamp_auto,timestamp_manual FROM capture_page WHERE timestamp_auto>0 OR timestamp_manual>0 ORDER BY student,copy,page',
    );
    annotationSourceChangedAt = Number(
      (
        await capture.all(
          "SELECT value FROM capture_variables WHERE name='annotate_source_change'",
        )
      )[0]?.value || 0,
    );
    if ((await capture.all('SELECT 1 FROM capture_failed LIMIT 1')).length)
      throw new Error('Unprocessed scans require review before archiving');
    const columns = await capture.all('PRAGMA table_info(capture_zone)');
    if (!columns.some((column) => ['image', 'imagedata'].includes(column.name)))
      throw new Error('Unsupported capture image schema');
    scores = await capture.all(
      'SELECT COALESCE(aa.manual,aa.auto) AS id,ss.*,st.title FROM scoring_score ss JOIN scoring_title st ON ss.question=st.question JOIN scoring_question sq ON ss.question=sq.question AND ss.student=sq.student AND sq.indicative=0 LEFT JOIN association_association aa ON aa.student=ss.student AND aa.copy=ss.copy ORDER BY ss.student,ss.copy,ss.question',
    );
  } finally {
    await capture.close();
  }
  if (!pages.length || !scores.length)
    throw new Error('Archive requires finalized grading and corrected papers');
  const capturedCopies = new Set(
    pages.map((page) => `${page.student}:${page.copy}`),
  );
  const scoredCopies = new Set(
    scores.map((score) => `${score.student}:${score.copy}`),
  );
  if (
    [...capturedCopies].some((key) => !scoredCopies.has(key)) ||
    [...scoredCopies].some((key) => !capturedCopies.has(key))
  )
    throw new Error('Captured copies and scored copies do not match');
  const csv = await fs.readFile(
    projectPath(root, project, 'students.csv'),
    'utf8',
  );
  if (!csv.trim()) throw new Error('Student CSV is missing');
  const report = await database(
    projectPath(root, project, 'data/report.sqlite'),
  );
  let reports: Record<string, any>[];
  let directories: Record<string, any>[];
  try {
    reports = await report.all(
      'SELECT student,copy,file,timestamp FROM report_student WHERE type=1',
    );
    directories = await report.all(
      'SELECT type,directory FROM report_directory',
    );
  } finally {
    await report.close();
  }
  const reportDirectory = String(
    directories.find((row) => row.type === 1)?.directory ||
      'cr/corrections/pdf',
  );

  const metadata: ArchiveMetadata = {
    version: 2,
    project,
    archivedAt: Date.now(),
    actor,
    cleanupPending: true,
    bytesBefore,
    correctionsDirectory: reportDirectory,
    copies: [],
    files: [],
  };
  const retain = async (filename: string) => {
    if (metadata.files.some((file) => file.filename === filename)) return;
    const bytes = await fs.readFile(projectPath(root, project, filename));
    metadata.files.push({
      filename,
      sha256: hash(bytes),
      ...(/\.pdf$/i.test(filename)
        ? {pages: (await PDFDocument.load(bytes)).getPageCount()}
        : {}),
    });
  };
  progress('Verifying final papers');
  for (const key of capturedCopies) {
    const copyPages = pages.filter(
      (page) => `${page.student}:${page.copy}` === key,
    );
    const item = reports.find((row) => `${row.student}:${row.copy}` === key);
    if (!item) throw new Error('A captured copy has no final PDF: ' + key);
    // AMC's PDF annotator records generation time in report_student; the legacy
    // capture_page.timestamp_annotate tracks image annotations and can stay zero.
    const generatedAt = Number(item.timestamp || 0);
    const sourceChangedAt = Math.max(
      annotationSourceChangedAt,
      ...copyPages.flatMap((page) => [
        Number(page.timestamp_auto || 0),
        Number(page.timestamp_manual || 0),
      ]),
    );
    if (
      !Number.isFinite(generatedAt) ||
      !Number.isFinite(sourceChangedAt) ||
      generatedAt <= 0 ||
      generatedAt < sourceChangedAt
    )
      throw new Error(
        'Corrected PDF is stale; annotate all papers before archiving: ' + key,
      );
    const source = projectPath(
      root,
      project,
      reportDirectory,
      String(item.file),
    );
    const pdf = await PDFDocument.load(await fs.readFile(source));
    if (pdf.getPageCount() !== copyPages.length)
      throw new Error('Final PDF does not cover every captured page: ' + key);
    await retain(path.relative(folder, source).split(path.sep).join('/'));
    metadata.copies.push({
      student: copyPages[0].student,
      copy: copyPages[0].copy,
      filename: path.relative(folder, source).split(path.sep).join('/'),
    });
  }

  progress('Preserving final reference PDFs');
  // Printing writes references in the project root. Older projects can store
  // these named documents in out/, alongside a disposable editor preview.
  for (const [option, fallback] of [
    ['doc_question', 'sujet.pdf'],
    ['doc_solution', 'corrige.pdf'],
    ['doc_catalog', 'catalog.pdf'],
    ['doc_indiv_solution', 'indiv-solution.pdf'],
  ]) {
    const filename = String(options[option] || fallback);
    let source: string | undefined;
    for (const parts of [[filename], ['out', filename]]) {
      const candidate = projectPath(root, project, ...parts);
      if (await fs.pathExists(candidate)) {
        source = candidate;
        break;
      }
    }
    if (!source) {
      if (option === 'doc_question')
        throw new Error('Final subject PDF is missing: ' + filename);
      continue;
    }
    const bytes = await fs.readFile(source);
    await PDFDocument.load(bytes);
    await retain(path.relative(folder, source).split(path.sep).join('/'));
  }

  // Include every corrected PDF, including reports not associated with a CSV row.
  const retainPdfs = async (directory: string) => {
    if (!(await fs.pathExists(directory))) return;
    for (const entry of await fs.readdir(directory, {withFileTypes: true})) {
      const filename = projectPath(
        root,
        project,
        path
          .relative(folder, path.join(directory, entry.name))
          .split(path.sep)
          .join('/'),
      );
      if (entry.isDirectory()) await retainPdfs(filename);
      else if (/\.pdf$/i.test(entry.name))
        await retain(path.relative(folder, filename).split(path.sep).join('/'));
    }
  };
  await retainPdfs(projectPath(root, project, reportDirectory));
  await writeJsonAtomic(projectPath(root, project, 'data.json'), exam);
  for (const filename of ['data.json', 'options.xml', 'students.csv'])
    await retain(filename);
  // This durable marker is the irreversible boundary. No scan is removed before it.
  await writeJsonAtomic(projectPath(root, project, 'archive.json'), metadata);
  return verifyArchive(root, project);
}
export async function mergeCorrectedPdfs(
  root: string,
  project: string,
  firstPageOnly: boolean,
) {
  const archive = await readArchive(root, project);
  const filenames = archive
    ? archive.copies.map(({filename}) => filename)
    : await activeCorrections(root, project);
  if (!filenames.length) throw new Error('No corrected PDFs available');
  const merged = await PDFDocument.create();
  for (const filename of filenames) {
    const bytes = await fs.readFile(projectPath(root, project, filename));
    const pdf = await PDFDocument.load(bytes);
    const indices = firstPageOnly ? [0] : pdf.getPageIndices();
    for (const page of await merged.copyPages(pdf, indices))
      merged.addPage(page);
  }
  return merged.save();
}

async function activeCorrections(root: string, project: string) {
  const folder = projectPath(root, project);
  const directory = projectPath(root, project, 'cr/corrections/pdf');
  const entries = await fs.readdir(directory, {
    recursive: true,
    withFileTypes: true,
  });
  return entries
    .filter((entry) => entry.isFile() && /\.pdf$/i.test(entry.name))
    .map((entry) =>
      path
        .relative(folder, path.join(entry.parentPath, entry.name))
        .split(path.sep)
        .join('/'),
    )
    .sort();
}

export async function cleanupArchive(root: string, project: string) {
  const metadata = await verifyArchive(root, project);
  const folder = projectPath(root, project);
  const normalized = (filename: string) =>
    process.platform === 'win32'
      ? path.normalize(filename).toLowerCase()
      : path.normalize(filename);
  const retained = new Set(
    metadata.files.map((file) =>
      normalized(projectPath(root, project, file.filename)),
    ),
  );
  const removeWorking = async (target: string) => {
    if (!(await fs.pathExists(target)) || retained.has(normalized(target)))
      return;
    const stat = await fs.lstat(target);
    if (stat.isSymbolicLink())
      throw new Error('Symbolic links require manual review');
    if (stat.isDirectory()) {
      for (const name of await fs.readdir(target)) {
        const child = projectPath(
          root,
          project,
          path
            .relative(folder, path.join(target, name))
            .split(path.sep)
            .join('/'),
        );
        await removeWorking(child);
      }
      if (!(await fs.readdir(target)).length) await fs.rmdir(target);
    } else await fs.remove(target);
  };
  // Keep all numerical capture data used by the normal Grade statistics queries.
  const captureFile = projectPath(root, project, 'data/capture.sqlite');
  const capture = new DatabaseSync(captureFile);
  try {
    const columns = capture.prepare('PRAGMA table_info(capture_zone)').all();
    if (columns.some((column) => column.name === 'imagedata'))
      capture.exec(
        "UPDATE capture_zone SET imagedata=X'' WHERE length(imagedata)>0",
      );
    capture.exec('VACUUM');
    if (capture.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok')
      throw new Error('Compacted capture database failed integrity check');
  } finally {
    capture.close();
  }
  for (const name of ['.git', 'scans', 'cr', 'exports', 'out'])
    await removeWorking(projectPath(root, project, name));
  for (const filename of await fs.readdir(folder))
    if (
      /^amc-compiled\./.test(filename) ||
      /^(source|questions_definition|questions_layout)\.(aux|log|toc|out|synctex\.gz)$/.test(
        filename,
      )
    )
      await removeWorking(projectPath(root, project, filename));
  const previewRoot = path.join(root, '.previews', project);
  if (await fs.pathExists(previewRoot)) {
    if (
      (await fs.lstat(path.join(root, '.previews'))).isSymbolicLink() ||
      (await fs.lstat(previewRoot)).isSymbolicLink()
    )
      throw new Error('Preview cache contains symbolic links');
    await fs.remove(previewRoot);
  }
  await verifyArchive(root, project);
  metadata.cleanupPending = false;
  await writeJsonAtomic(projectPath(root, project, 'archive.json'), metadata);
  return {
    bytesBefore: metadata.bytesBefore,
    bytesAfter: await directoryBytes(folder),
  };
}
