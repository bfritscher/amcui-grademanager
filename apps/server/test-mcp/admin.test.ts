import {
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {createClient, type RedisClientType} from 'redis';
import {createHash} from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {PDFDocument} from 'pdf-lib';
import bcrypt from 'bcrypt';
import nodemailer from 'nodemailer';
import express from 'express';
import request from 'supertest';
import * as Y from 'yjs';
import {createSection, putEntity, readExam} from '@amcui/exam-core';
import {AdminStore, AdminError} from '../src/admin/store.js';
import {AdminMail} from '../src/admin/mail.js';
import {AdminAccounts, registrationSchema} from '../src/admin/accounts.js';
import {AdminJobs} from '../src/admin/jobs.js';
import {AdminService} from '../src/admin/service.js';
import {ProjectLifecycle} from '../src/admin/lifecycle.js';
import {
  prepareArchive,
  cleanupArchive,
  mergeCorrectedPdfs,
  verifyArchive,
  renameArchive,
  measureProject,
} from '../src/admin/disk.js';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.remove(root);
});
async function temporary() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'amcui-admin-'));
  roots.push(root);
  return root;
}
const options = {
  note_min: '1',
  note_max: '6',
  note_grain: '0.1',
  points_max: '10',
  final_grade_formula: 'row.Grade',
};
const csv = 'id,name,Total,Grade,FinalGrade\n123,Alice,8,5,5\n';

it('validates registration password byte length and normalizes identity fields', () => {
  expect(
    registrationSchema.parse({
      username: 'Alice',
      email: 'Alice@Example.org',
      displayName: ' Alice ',
      password: 'long-password-123',
    }),
  ).toMatchObject({
    username: 'alice',
    email: 'alice@example.org',
    displayName: 'Alice',
  });
  expect(
    registrationSchema.safeParse({
      username: 'alice',
      email: 'a@example.org',
      displayName: 'Alice',
      password: 'é'.repeat(40),
    }).success,
  ).toBe(false);
});
async function archiveFixture() {
  const root = await temporary();
  const folder = path.join(root, 'exam');
  for (const name of [
    'data',
    'scans',
    'out',
    'cr/corrections/pdf',
    'src/graphics',
    '.git',
  ])
    await fs.ensureDir(path.join(folder, name));
  await fs.writeFile(path.join(folder, 'students.csv'), csv);
  await fs.writeFile(
    path.join(folder, 'options.xml'),
    '<project><doc_question>sujet.pdf</doc_question>' +
      Object.entries(options)
        .map(([key, value]) => `<${key}>${value}</${key}>`)
        .join('') +
      '</project>',
  );
  const schemas: Record<string, string> = {
    capture:
      'CREATE TABLE capture_page(student INTEGER,page INTEGER,copy INTEGER,src TEXT,timestamp_auto INTEGER,timestamp_manual INTEGER,timestamp_annotate INTEGER); INSERT INTO capture_page VALUES(1,1,0,"%PROJET/scans/a.png",10,10,0); CREATE TABLE capture_variables(name TEXT UNIQUE,value TEXT); INSERT INTO capture_variables VALUES("annotate_source_change","15"); CREATE TABLE capture_failed(filename TEXT); CREATE TABLE capture_zone(imagedata BLOB); INSERT INTO capture_zone VALUES(zeroblob(2000000));',
    scoring:
      'CREATE TABLE scoring_score(student INTEGER,copy INTEGER,question INTEGER,score REAL,max REAL,why TEXT); INSERT INTO scoring_score VALUES(1,0,1,8,10,""); CREATE TABLE scoring_title(question INTEGER,title TEXT); INSERT INTO scoring_title VALUES(1,"Q1"); CREATE TABLE scoring_question(student INTEGER,question INTEGER,indicative INTEGER); INSERT INTO scoring_question VALUES(1,1,0);',
    association:
      'CREATE TABLE association_association(student INTEGER,copy INTEGER,manual TEXT,auto TEXT); INSERT INTO association_association VALUES(1,0,NULL,"123");',
    layout: 'CREATE TABLE layout_page(student INTEGER);',
    report:
      'CREATE TABLE report_student(student INTEGER,copy INTEGER,file TEXT,type INTEGER,timestamp INTEGER); INSERT INTO report_student VALUES(1,0,"alice.pdf",1,20); CREATE TABLE report_directory(type INTEGER,directory TEXT); INSERT INTO report_directory VALUES(1,"cr/corrections/pdf");',
  };
  for (const [name, sql] of Object.entries(schemas)) {
    const db = new DatabaseSync(path.join(folder, 'data', name + '.sqlite'), {
      enableDoubleQuotedStringLiterals: true,
    });
    db.exec(sql);
    db.close();
  }
  const pdf = await PDFDocument.create();
  pdf.addPage();
  await fs.writeFile(path.join(folder, 'sujet.pdf'), await pdf.save());
  await fs.writeFile(
    path.join(folder, 'cr/corrections/pdf/alice.pdf'),
    await pdf.save(),
  );
  await fs.writeFile(path.join(folder, 'scans/a.png'), 'source scan');
  await fs.writeFile(path.join(folder, '.git/history'), 'old versions');
  await fs.writeFile(path.join(folder, 'src/graphics/retained.png'), 'asset');
  await fs.writeFile(
    path.join(folder, 'custom-source.sty'),
    'keep unknown source',
  );
  const doc = new Y.Doc();
  putEntity(doc, 'sections', createSection());
  const exam = readExam(doc);
  doc.destroy();
  return {root, folder, exam};
}
it('preserves normal project data and PDFs while reclaiming scans, Git and image BLOBs', async () => {
  const {root, folder, exam} = await archiveFixture();
  const manifest = await prepareArchive(root, 'exam', exam, 'admin');
  expect(manifest.copies).toEqual([
    {student: 1, copy: 0, filename: 'cr/corrections/pdf/alice.pdf'},
  ]);
  expect(await fs.pathExists(path.join(folder, 'data/capture.sqlite'))).toBe(
    true,
  );
  const result = await cleanupArchive(root, 'exam');
  expect(result.bytesBefore - result.bytesAfter).toBeGreaterThan(1_000_000);
  for (const name of ['scans', '.git', 'out'])
    expect(await fs.pathExists(path.join(folder, name))).toBe(false);
  expect(
    await fs.pathExists(path.join(folder, 'src/graphics/retained.png')),
  ).toBe(true);
  expect(await fs.pathExists(path.join(folder, 'custom-source.sty'))).toBe(
    true,
  );
  expect(await fs.readFile(path.join(folder, 'students.csv'), 'utf8')).toBe(
    csv,
  );
  for (const name of ['capture', 'scoring', 'association', 'layout', 'report'])
    expect(
      await fs.pathExists(path.join(folder, 'data', name + '.sqlite')),
    ).toBe(true);
  const capture = new DatabaseSync(path.join(folder, 'data/capture.sqlite'));
  expect(
    capture.prepare('SELECT length(imagedata) bytes FROM capture_zone').get()
      ?.bytes,
  ).toBe(0);
  expect(
    capture.prepare('SELECT student,page,copy FROM capture_page').get(),
  ).toMatchObject({student: 1, page: 1, copy: 0});
  capture.close();
  expect(
    manifest.files.some(({filename}) => filename.includes('combined_')),
  ).toBe(false);
  expect(await fs.pathExists(path.join(folder, '.archive'))).toBe(false);
  expect(await verifyArchive(root, 'exam')).toEqual({
    ...manifest,
    cleanupPending: false,
  });
  expect((await measureProject(root, 'exam')).students).toBe(1);
  await cleanupArchive(root, 'exam'); // Restart after partial cleanup is safe.
});
it('preserves printed reference PDFs from the project root and excludes editor previews', async () => {
  const {root, folder, exam} = await archiveFixture();
  const expected = ['sujet.pdf', 'corrige.pdf', 'catalog.pdf'];
  for (const [index, filename] of expected.entries()) {
    const pdf = await PDFDocument.create();
    pdf.addPage([400 + index, 600]);
    await fs.writeFile(path.join(folder, filename), await pdf.save());
  }
  await fs.writeFile(path.join(folder, 'out/out.pdf'), 'disposable preview');
  const manifest = await prepareArchive(root, 'exam', exam, 'admin');
  expect(manifest.files.some((file) => file.filename === 'out/out.pdf')).toBe(
    false,
  );
  for (const filename of expected) {
    const document = manifest.files.find((file) => file.filename === filename);
    expect(document).toBeDefined();
    expect(await fs.readFile(path.join(folder, document!.filename))).toEqual(
      await fs.readFile(path.join(folder, filename)),
    );
  }
  expect(await verifyArchive(root, 'exam')).toEqual(manifest);
});
it('merges individual papers on demand without saving derivatives', async () => {
  const {root, folder, exam} = await archiveFixture();
  const corrections = path.join(folder, 'cr/corrections');
  const second = await PDFDocument.create();
  second.addPage([200, 300]);
  second.addPage([250, 300]);
  await fs.writeFile(
    path.join(corrections, 'pdf/aaron.pdf'),
    await second.save(),
  );
  const sizes = async (firstPageOnly: boolean) => {
    const bytes = await mergeCorrectedPdfs(root, 'exam', firstPageOnly);
    return (await PDFDocument.load(bytes))
      .getPages()
      .map((page) => Math.round(page.getWidth()));
  };
  // Active projects use filename order. Archived projects use AMC copy order.
  expect(await sizes(false)).toEqual([200, 250, 595]);
  expect(await sizes(true)).toEqual([200, 595]);
  for (const [name, sql] of [
    [
      'capture',
      "INSERT INTO capture_page VALUES(2,1,0,'a',10,10,0),(2,2,0,'b',10,10,0)",
    ],
    [
      'scoring',
      "INSERT INTO scoring_score VALUES(2,0,1,8,10,''); INSERT INTO scoring_question VALUES(2,1,0)",
    ],
    ['report', "INSERT INTO report_student VALUES(2,0,'aaron.pdf',1,20)"],
  ] as const) {
    const db = new DatabaseSync(path.join(folder, 'data', name + '.sqlite'));
    db.exec(sql);
    db.close();
  }
  // Clean up previously generated files when archiving an active project.
  await fs.writeFile(path.join(corrections, 'combined_all.pdf'), 'stale');
  await fs.writeFile(path.join(corrections, 'combined_firstpage.pdf'), 'stale');
  await fs.outputFile(
    path.join(corrections, 'pdf_firstpage/alice.pdf'),
    'stale',
  );
  await prepareArchive(root, 'exam', exam, 'admin');
  await cleanupArchive(root, 'exam');
  expect(await sizes(false)).toEqual([595, 200, 250]);
  expect(await sizes(true)).toEqual([595, 200]);
  expect(await fs.readdir(corrections)).toEqual(['pdf']);
  expect((await verifyArchive(root, 'exam')).cleanupPending).toBe(false);
});
it('keeps archived files verifiable under the new project name', async () => {
  const {root, folder, exam} = await archiveFixture();
  await prepareArchive(root, 'exam', exam, 'teacher');
  await cleanupArchive(root, 'exam');
  const original = await verifyArchive(root, 'exam');
  await renameArchive(root, 'exam', 'renamed');
  expect(await fs.pathExists(folder)).toBe(false);
  expect(await verifyArchive(root, 'renamed')).toEqual({
    ...original,
    project: 'renamed',
  });
});
it('recovers the permanent lock from disk and resumes an interrupted cleanup without a snapshot directory', async () => {
  const {root, folder, exam} = await archiveFixture();
  const metadata = await prepareArchive(root, 'exam', exam, 'teacher');
  const lifecycle = new ProjectLifecycle(
    {redis: {HGETALL: async () => ({})}} as unknown as AdminStore,
    root,
  );
  expect(await lifecycle.state('exam')).toBe('archived');
  await expect(lifecycle.writable('exam')).rejects.toThrow('archived');
  expect(await fs.pathExists(path.join(folder, 'scans/a.png'))).toBe(true);
  await fs.remove(path.join(folder, '.git'));
  expect(await prepareArchive(root, 'exam', exam, 'another-user')).toEqual(
    metadata,
  );
  await cleanupArchive(root, 'exam');
  expect((await verifyArchive(root, 'exam')).cleanupPending).toBe(false);
  expect(await fs.pathExists(path.join(folder, 'scans'))).toBe(false);
  expect(
    await fs.pathExists(path.join(folder, 'cr/corrections/pdf/alice.pdf')),
  ).toBe(true);
});
it('blocks unsupported capture image schemas before publishing the lock or deleting inputs', async () => {
  const {root, folder, exam} = await archiveFixture();
  const capture = new DatabaseSync(path.join(folder, 'data/capture.sqlite'));
  capture.exec(
    'ALTER TABLE capture_zone RENAME COLUMN imagedata TO custom_image',
  );
  capture.close();
  await expect(prepareArchive(root, 'exam', exam, 'teacher')).rejects.toThrow(
    'Unsupported capture image schema',
  );
  expect(await fs.pathExists(path.join(folder, 'archive.json'))).toBe(false);
  expect(await fs.pathExists(path.join(folder, 'scans/a.png'))).toBe(true);
});
it('supports subjects stored in the legacy output folder without a root subject', async () => {
  const {root, folder, exam} = await archiveFixture();
  await fs.move(
    path.join(folder, 'sujet.pdf'),
    path.join(folder, 'out/sujet.pdf'),
  );
  const manifest = await prepareArchive(root, 'exam', exam, 'admin');
  expect(
    manifest.files.some((file) => file.filename.endsWith('sujet.pdf')),
  ).toBe(true);
});
it('does not require an output folder when the final subject is in the project root', async () => {
  const {root, folder, exam} = await archiveFixture();
  await fs.remove(path.join(folder, 'out'));
  const manifest = await prepareArchive(root, 'exam', exam, 'admin');
  expect(
    manifest.files.some((file) => file.filename.endsWith('sujet.pdf')),
  ).toBe(true);
});
it('preserves source data when the final subject is genuinely missing', async () => {
  const {root, folder, exam} = await archiveFixture();
  await fs.remove(path.join(folder, 'sujet.pdf'));
  await expect(prepareArchive(root, 'exam', exam, 'admin')).rejects.toThrow(
    'Final subject PDF is missing',
  );
  expect(await fs.pathExists(path.join(folder, 'scans/a.png'))).toBe(true);
  expect(await fs.pathExists(path.join(folder, 'data/capture.sqlite'))).toBe(
    true,
  );
  expect(await fs.pathExists(path.join(folder, 'archive.json'))).toBe(false);
});
it('accepts current corrected PDFs when legacy page annotation timestamps are unset', async () => {
  const {root, exam} = await archiveFixture();
  const manifest = await prepareArchive(root, 'exam', exam, 'admin');
  expect(manifest.copies).toEqual([
    {student: 1, copy: 0, filename: 'cr/corrections/pdf/alice.pdf'},
  ]);
  expect(await verifyArchive(root, 'exam')).toEqual(manifest);
});
it.each([
  ['automatic capture', 'capture', 'UPDATE capture_page SET timestamp_auto=21'],
  [
    'manual correction',
    'capture',
    'UPDATE capture_page SET timestamp_manual=21',
  ],
  [
    'grading or annotation settings',
    'capture',
    "UPDATE capture_variables SET value='21' WHERE name='annotate_source_change'",
  ],
  ['outdated PDF', 'report', 'UPDATE report_student SET timestamp=9'],
  [
    'missing PDF timestamp',
    'report',
    'UPDATE report_student SET timestamp=NULL',
  ],
  ['zero PDF timestamp', 'report', 'UPDATE report_student SET timestamp=0'],
])(
  'preserves source data when %s makes the corrected PDF stale',
  async (_name, database, sql) => {
    const {root, folder, exam} = await archiveFixture();
    const capture = new DatabaseSync(path.join(folder, 'data/capture.sqlite'));
    // A legacy image annotation must not make an outdated final PDF acceptable.
    capture.exec('UPDATE capture_page SET timestamp_annotate=30');
    capture.close();
    const db = new DatabaseSync(
      path.join(folder, 'data', database + '.sqlite'),
    );
    db.exec(sql);
    db.close();
    await expect(prepareArchive(root, 'exam', exam, 'admin')).rejects.toThrow(
      'annotate all papers before archiving',
    );
    expect(await fs.pathExists(path.join(folder, 'scans/a.png'))).toBe(true);
    expect(await fs.pathExists(path.join(folder, 'data/capture.sqlite'))).toBe(
      true,
    );
    expect(await fs.pathExists(path.join(folder, 'archive.json'))).toBe(false);
  },
);
it('leaves source scans and databases intact when final PDFs are incomplete', async () => {
  const {root, folder, exam} = await archiveFixture();
  const pdf = await PDFDocument.create();
  pdf.addPage();
  pdf.addPage();
  await fs.writeFile(
    path.join(folder, 'cr/corrections/pdf/alice.pdf'),
    await pdf.save(),
  );
  await expect(prepareArchive(root, 'exam', exam, 'admin')).rejects.toThrow(
    'every captured page',
  );
  expect(await fs.pathExists(path.join(folder, 'scans/a.png'))).toBe(true);
  expect(await fs.pathExists(path.join(folder, 'data/capture.sqlite'))).toBe(
    true,
  );
  expect(await fs.pathExists(path.join(folder, 'archive.json'))).toBe(false);
});
it('does not delete source files after archive corruption', async () => {
  const {root, folder, exam} = await archiveFixture();
  await prepareArchive(root, 'exam', exam, 'admin');
  await fs.appendFile(path.join(folder, 'students.csv'), 'corruption');
  await expect(cleanupArchive(root, 'exam')).rejects.toThrow('checksum');
  expect(await fs.pathExists(path.join(folder, 'scans/a.png'))).toBe(true);
});
it('allows extra files in scans and removes them only during archive cleanup', async () => {
  const {root, folder, exam} = await archiveFixture();
  const extra = path.join(folder, 'scans/PRC-CA1-000_1027_001.tif');
  await fs.writeFile(extra, 'extra scan');
  await prepareArchive(root, 'exam', exam, 'admin');
  expect(await fs.pathExists(extra)).toBe(true);
  await cleanupArchive(root, 'exam');
  expect(await fs.pathExists(extra)).toBe(false);
  expect((await verifyArchive(root, 'exam')).cleanupPending).toBe(false);
});
it('blocks archiving when AMC records a failed capture', async () => {
  const {root, folder, exam} = await archiveFixture();
  const db = new DatabaseSync(path.join(folder, 'data/capture.sqlite'));
  db.exec("INSERT INTO capture_failed VALUES('failed.tif')");
  db.close();
  await expect(prepareArchive(root, 'exam', exam, 'admin')).rejects.toThrow(
    'Unprocessed scans',
  );
  expect(await fs.pathExists(path.join(folder, 'scans/a.png'))).toBe(true);
});
it('blocks archiving when captured copies lack scores', async () => {
  const {root, folder, exam} = await archiveFixture();
  const db = new DatabaseSync(path.join(folder, 'data/capture.sqlite'));
  db.exec(
    "INSERT INTO capture_page VALUES(2,1,0,'%PROJET/scans/a.png',10,10,20)",
  );
  db.close();
  await expect(prepareArchive(root, 'exam', exam, 'admin')).rejects.toThrow(
    'scored copies do not match',
  );
});
it('counts quoted multiline CSV rows correctly during disk inventory', async () => {
  const root = await temporary();
  await fs.ensureDir(path.join(root, 'exam'));
  await fs.writeFile(
    path.join(root, 'exam/students.csv'),
    'id,name\n1,"Alice\nExample"\n2,Bob\n',
  );
  expect((await measureProject(root, 'exam')).students).toBe(2);
});
it('retains disk measurements when a legacy Git folder has no usable history', async () => {
  const {root} = await archiveFixture();
  const row = await measureProject(root, 'exam');
  expect(row.bytes).toBeGreaterThan(2000000);
  expect(row.students).toBe(1);
  expect(row.commits).toBeNull();
  expect(row.error).toContain('Git history unavailable');
});

describe.runIf(!!process.env.AMCUI_TEST_REDIS_URL)(
  'persistent account and job integration',
  () => {
    let redis: RedisClientType;
    let store: AdminStore;
    let accounts: AdminAccounts;
    let mail: AdminMail;
    let roles: Map<string, Set<string>>;
    beforeAll(async () => {
      const url = new URL(process.env.AMCUI_TEST_REDIS_URL!);
      url.pathname = '/1';
      redis = (await createClient({
        url: url.toString(),
      }).connect()) as RedisClientType;
    });
    afterAll(async () => {
      await redis.quit();
    });
    beforeEach(async () => {
      await redis.FLUSHDB();
      store = new AdminStore(redis);
      roles = new Map();
      mail = new AdminMail(store, {
        AMCUI_SMTP_HOST: 'localhost',
        AMCUI_MAIL_FROM: 'admin@example.org',
        AMCUI_WEB_URL: 'https://example.org',
        AMCUI_ADMIN_EMAILS: 'admin@example.org',
      });
      accounts = new AdminAccounts(store, mail, {
        userRoles: async (username) => [...(roles.get(username) || [])],
        roleUsers: async (role) =>
          [...roles]
            .filter(([, value]) => value.has(role))
            .map(([name]) => name),
        addUserRoles: async (username, added) => {
          const target = roles.get(username) || new Set();
          for (const role of typeof added === 'string' ? [added] : added)
            target.add(role);
          roles.set(username, target);
        },
        removeUserRoles: async (username, role) => {
          roles.get(username)?.delete(role);
        },
      });
    });
    const seed = async (username: string, memberships: string[] = []) => {
      await redis.SET(
        'user:' + username,
        JSON.stringify({
          username,
          password: await bcrypt.hash('long-password-123', 4),
          authenticators: [
            {label: 'existing', type: 'authenticator', secret: 'private'},
          ],
        }),
      );
      await redis.SADD('amcui:admin:users', username);
      roles.set(username, new Set(memberships));
    };
    const register = () =>
      accounts.register({
        username: 'Alice',
        email: 'alice@example.org',
        displayName: 'Alice',
        password: 'long-password-123',
      });
    async function token() {
      const ids = await redis.ZRANGE('amcui:admin:mailqueue', 0, -1);
      const message = await store.get<any>('mail:' + ids[0]);
      return new URL(
        message.text.match(/https:\/\/[^\s]+/)[0],
      ).searchParams.get('verify')!;
    }
    const emailKey = (email: string) =>
      'amcui:admin:email:' + createHash('sha256').update(email).digest('hex');
    it('adds a trimmed Unicode display name without changing legacy credentials or access', async () => {
      await seed('legacy');
      const credentials = await redis.GET('user:legacy');
      await expect(
        accounts.updateDisplayName('legacy', ' Élodie Müller ', 'admin'),
      ).resolves.toEqual({username: 'legacy', displayName: 'Élodie Müller'});
      expect(await redis.GET('user:legacy')).toBe(credentials);
      expect(await accounts.active('legacy', 0)).toBe(true);
      expect((await accounts.list())[0].displayName).toBe('Élodie Müller');
      const audit = await store.auditList();
      expect(audit).toEqual([
        expect.objectContaining({
          actor: 'admin',
          action: 'account.name',
          target: 'legacy',
        }),
      ]);
      expect(JSON.stringify(audit)).not.toContain('Élodie Müller');
    });
    it('updates a name without invalidating the account email or its verification link', async () => {
      await register();
      const verification = await token();
      const before = await accounts.meta('alice');
      await accounts.updateDisplayName('alice', 'Alice Example', 'admin');
      expect(await accounts.meta('alice')).toEqual({
        ...before,
        displayName: 'Alice Example',
      });
      expect(await redis.GET(emailKey('alice@example.org'))).toBe('alice');
      await accounts.verify(verification);
      const verified = await accounts.meta('alice');
      await accounts.updateDisplayName('alice', 'Alice Renamed', 'admin');
      expect(await accounts.meta('alice')).toEqual({
        ...verified,
        displayName: 'Alice Renamed',
      });
    });
    it('rejects invalid names and missing or retired accounts without modifying stored names', async () => {
      await seed('legacy');
      for (const name of [
        '',
        '   ',
        'a'.repeat(151),
        'Alice\u0000Example',
        null,
      ])
        await expect(
          accounts.updateDisplayName('legacy', name, 'admin'),
        ).rejects.toThrow();
      expect((await accounts.meta('legacy')).displayName).toBeUndefined();
      await expect(
        accounts.updateDisplayName('missing', 'Valid name', 'admin'),
      ).rejects.toMatchObject({status: 404});
      for (const status of ['merging', 'merged']) {
        await store.set(
          'account:' + createHash('sha256').update('legacy').digest('hex'),
          {
            username: 'legacy',
            status,
            sessionVersion: 0,
            displayName: 'Original',
          },
        );
        await expect(
          accounts.updateDisplayName('legacy', 'Changed', 'admin'),
        ).rejects.toMatchObject({status: 409});
        expect((await accounts.meta('legacy')).displayName).toBe('Original');
      }
    });
    it('adds a normalized email to a legacy account without changing credentials or access', async () => {
      await seed('legacy');
      const credentials = await redis.GET('user:legacy');
      await expect(
        accounts.updateEmail('legacy', ' Legacy@Example.org ', 'admin'),
      ).resolves.toEqual({username: 'legacy', email: 'legacy@example.org'});
      expect(await redis.GET('user:legacy')).toBe(credentials);
      expect(await accounts.active('legacy', 0)).toBe(true);
      expect(await redis.GET(emailKey('legacy@example.org'))).toBe('legacy');
      expect((await accounts.meta('legacy')).verifiedAt).toBeUndefined();
      const audit = await store.auditList();
      expect(audit).toEqual([
        expect.objectContaining({
          actor: 'admin',
          action: 'account.email',
          target: 'legacy',
        }),
      ]);
      expect(JSON.stringify(audit)).not.toContain('legacy@example.org');
    });
    it('replaces the email reservation and clears verification without changing account state or sessions', async () => {
      await seed('alice');
      await store.set(
        'account:' + createHash('sha256').update('alice').digest('hex'),
        {
          username: 'alice',
          status: 'active',
          sessionVersion: 7,
          email: 'old@example.org',
          verifiedAt: 123,
          displayName: 'Alice',
        },
      );
      await redis.SET(emailKey('old@example.org'), 'alice');
      await accounts.updateEmail('alice', 'new@example.org', 'admin');
      expect(await redis.GET(emailKey('old@example.org'))).toBeNull();
      expect(await redis.GET(emailKey('new@example.org'))).toBe('alice');
      expect(await accounts.meta('alice')).toEqual({
        username: 'alice',
        status: 'active',
        sessionVersion: 7,
        email: 'new@example.org',
        displayName: 'Alice',
      });
      expect(await accounts.active('alice', 7)).toBe(true);
    });
    it('rejects duplicate and invalid addresses without changing either account', async () => {
      await register();
      await seed('legacy');
      await expect(
        accounts.updateEmail('legacy', 'ALICE@EXAMPLE.ORG', 'admin'),
      ).rejects.toMatchObject({status: 409});
      for (const email of [
        '',
        'invalid',
        'a@example.org\r\nBcc: b@example.org',
        null,
      ])
        await expect(
          accounts.updateEmail('legacy', email, 'admin'),
        ).rejects.toThrow();
      expect((await accounts.meta('legacy')).email).toBeUndefined();
      expect((await accounts.meta('alice')).email).toBe('alice@example.org');
      expect(await redis.GET(emailKey('alice@example.org'))).toBe('alice');
    });
    it('invalidates old verification links and queued messages while allowing verification to be resent', async () => {
      await register();
      const oldToken = await token();
      await accounts.updateEmail('alice', 'corrected@example.org', 'admin');
      await expect(accounts.verify(oldToken)).rejects.toThrow(
        'Invalid or expired',
      );
      expect(await redis.ZCARD('amcui:admin:mailqueue')).toBe(0);
      expect((await accounts.meta('alice')).status).toBe('unverified');
      await accounts.resend('alice', 'long-password-123');
      const [id] = await redis.ZRANGE('amcui:admin:mailqueue', 0, -1);
      expect((await store.get<any>('mail:' + id)).to).toBe(
        'corrected@example.org',
      );
      await accounts.verify(await token());
      expect((await accounts.meta('alice')).status).toBe('pending');
    });
    it('keeps email ownership unique when registration races an administrator update', async () => {
      await seed('legacy');
      await Promise.allSettled([
        accounts.updateEmail('legacy', 'shared@example.org', 'admin'),
        accounts.register({
          username: 'new-user',
          email: 'shared@example.org',
          displayName: 'New user',
          password: 'long-password-123',
        }),
      ]);
      const owner = await redis.GET(emailKey('shared@example.org'));
      expect(['legacy', 'new-user']).toContain(owner);
      const owners = (await accounts.list())
        .filter((row) => row.email === 'shared@example.org')
        .map((row) => row.username);
      expect(owners).toEqual([owner]);
    });
    it('rejects missing or retired accounts and keeps unchanged addresses verified', async () => {
      await expect(
        accounts.updateEmail('missing', 'a@example.org', 'admin'),
      ).rejects.toMatchObject({status: 404});
      await register();
      await accounts.verify(await token());
      const before = await accounts.meta('alice');
      await accounts.updateEmail('alice', 'alice@example.org', 'admin');
      expect(await accounts.meta('alice')).toEqual(before);
      for (const status of ['merging', 'merged']) {
        await store.set(
          'account:' + createHash('sha256').update('alice').digest('hex'),
          {...before, status},
        );
        await expect(
          accounts.updateEmail('alice', 'changed@example.org', 'admin'),
        ).rejects.toMatchObject({status: 409});
      }
    });
    it.each([
      {
        route: 'email',
        field: 'email',
        valid: 'New@Example.org',
        saved: 'new@example.org',
        invalid: 'not-an-email',
      },
      {
        route: 'name',
        field: 'displayName',
        valid: ' Élodie Müller ',
        saved: 'Élodie Müller',
        invalid: '',
      },
    ])(
      'requires administrator access to the $route update route',
      async ({route, field, valid, saved, invalid}) => {
        await seed('legacy');
        const administration = new AdminService(
          store,
          accounts,
          new ProjectLifecycle(store, await temporary()),
          {} as any,
          async () => {},
        );
        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
          req.user = {username: 'operator'};
          next();
        });
        administration.install(
          app,
          (req, res, next) =>
            req.headers['x-test-admin'] === 'true'
              ? next()
              : void res.sendStatus(403),
          (_req, _res, next) => next(),
          (_req, _res, next) => next(),
        );
        app.use((error: any, _req: any, res: any, _next: any) =>
          res
            .status(error.status || (error.name === 'ZodError' ? 400 : 500))
            .json({error: error.message}),
        );
        await request(app)
          .post('/admin/user/legacy/' + route)
          .send({[field]: valid})
          .expect(403);
        expect(await accounts.meta('legacy')).not.toHaveProperty(field);
        await request(app)
          .post('/admin/user/legacy/' + route)
          .set('x-test-admin', 'true')
          .send({[field]: invalid})
          .expect(400);
        const response = await request(app)
          .post('/admin/user/legacy/' + route)
          .set('x-test-admin', 'true')
          .send({[field]: valid})
          .expect(200);
        expect(response.body).toEqual({
          username: 'legacy',
          [field]: saved,
        });
      },
    );
    it('requires verification and approval, keeps existing accounts active, and never overwrites duplicate credentials', async () => {
      await seed('admin', ['admin']);
      expect(await accounts.active('admin', 0)).toBe(true);
      await register();
      const before = await redis.GET('user:alice');
      expect(await accounts.active('alice')).toBe(false);
      await register();
      expect(await redis.GET('user:alice')).toBe(before);
      const verification = await token();
      await accounts.verify(verification);
      await expect(accounts.verify(verification)).rejects.toThrow(
        'Invalid or expired',
      );
      expect((await accounts.meta('alice')).status).toBe('pending');
      await accounts.transition('alice', 'active', 'admin');
      expect(await accounts.active('alice', 1)).toBe(true);
      expect(await accounts.active('alice', 0)).toBe(false);
    });
    it('rejects expired verification and rotates resend links', async () => {
      await register();
      const first = await token();
      await accounts.resend('alice', 'long-password-123');
      await expect(accounts.verify(first)).rejects.toThrow();
      const meta = await accounts.meta('alice');
      await redis.DEL('amcui:admin:verify:' + meta.verificationHash);
      expect(meta.status).toBe('unverified');
    });
    it('revokes sessions and grants on disabling, and protects the last administrator', async () => {
      await seed('admin', ['admin']);
      await seed('alice', ['exam']);
      accounts.revokeGrants = vi.fn(async () => {});
      accounts.disconnect = vi.fn(async () => {});
      await expect(
        accounts.transition('admin', 'disabled', 'admin'),
      ).rejects.toThrow('last active administrator');
      await accounts.transition('alice', 'disabled', 'admin');
      expect(await accounts.active('alice', 0)).toBe(false);
      expect(accounts.revokeGrants).toHaveBeenCalledWith('alice');
      expect(accounts.disconnect).toHaveBeenCalledWith('alice');
    });
    it('merges memberships and activity, preserves target credentials, and resumes after a membership failure', async () => {
      await seed('admin', ['admin']);
      await seed('old', ['a', 'b']);
      await seed('current', ['b', 'c']);
      const credentials = await redis.GET('user:current');
      await accounts.activity('old', 'human');
      await redis.ZADD('user:old:recent', {score: 10, value: 'a'});
      const id = await accounts.prepareMerge('old', 'current');
      const original = accounts.acl.removeUserRoles;
      let failed = false;
      accounts.acl.removeUserRoles = async (name, role) => {
        if (!failed) {
          failed = true;
          throw new Error('Temporary failure');
        }
        return original(name, role);
      };
      await expect(accounts.merge(id)).rejects.toThrow('Temporary failure');
      expect(await accounts.active('old')).toBe(false);
      expect(await accounts.active('current')).toBe(false);
      await accounts.merge(id);
      await accounts.merge(id);
      expect(await accounts.acl.userRoles('current')).toEqual(['b', 'c', 'a']);
      expect(await accounts.acl.userRoles('old')).toEqual([]);
      expect((await accounts.meta('old')).mergedInto).toBe('current');
      expect(await accounts.active('current', 0)).toBe(false);
      expect(await accounts.active('current', 1)).toBe(true);
      expect(await redis.GET('user:current')).toBe(credentials);
      expect(await redis.ZSCORE('user:current:recent', 'a')).toBe(10);
    });
    it('records unknown historical activity instead of flagging an unused account', async () => {
      await seed('legacy');
      const [row] = await accounts.list();
      expect(row.lastHumanActivityAt).toBeNull();
      expect(row.inactive).toBe(false);
    });
    it('resumes merge finalization after source retirement without overwriting newer survivor credentials', async () => {
      await seed('old', ['a']);
      await seed('current', ['b']);
      const id = await accounts.prepareMerge('old', 'current');
      const original = store.set.bind(store);
      let fail = true;
      vi.spyOn(store, 'set').mockImplementation(async (key, value: any) => {
        if (
          fail &&
          value?.username === 'current' &&
          value.status === 'active'
        ) {
          fail = false;
          throw new Error('Interrupted finalization');
        }
        return original(key, value);
      });
      await expect(accounts.merge(id)).rejects.toThrow(
        'Interrupted finalization',
      );
      expect((await accounts.meta('old')).status).toBe('merged');
      expect((await accounts.meta('current')).status).toBe('merging');
      const update = vi.fn(async () => {});
      await expect(
        accounts.updateCredentials('current', 'admin', 'reset', update),
      ).rejects.toThrow('merged');
      expect(update).not.toHaveBeenCalled();
      await accounts.merge(id);
      expect(await accounts.active('current', 1)).toBe(true);
    });
    it('keeps a partially emailed registration non-active', async () => {
      vi.spyOn(mail, 'enqueue').mockRejectedValueOnce(
        new Error('Queue temporarily unavailable'),
      );
      await expect(register()).rejects.toThrow('Queue temporarily unavailable');
      expect((await accounts.meta('alice')).status).toBe('unverified');
      expect(await accounts.active('alice')).toBe(false);
    });
    it('persists failed jobs and resumes queued work after worker replacement', async () => {
      const first = new AdminJobs(store);
      first.register('example', async () => {
        throw new Error('Temporary failure');
      });
      const job = await first.enqueue('example', 'admin', 'exam');
      await first.tick();
      expect((await first.list())[0].state).toBe('failed');
      const next = new AdminJobs(store);
      next.register('example', async (_job, progress) => {
        await progress('Working');
        return {saved: true};
      });
      await next.retry(job.id);
      await next.tick();
      expect((await next.list())[0]).toMatchObject({
        state: 'completed',
        result: {saved: true},
      });
    });
    it('blocks archived mutation and GET regeneration routes while permitting static reads and copying out', async () => {
      const root = await temporary();
      const lifecycle = new ProjectLifecycle(store, root);
      await redis.HSET('project:old:status', 'archived', '123');
      const app = express();
      app.use(express.json());
      app.use('/project/:project', lifecycle.middleware);
      app.all('/project/:project/*', (_req, res) => res.sendStatus(200));
      app.use((error: AdminError, _req: any, res: any, _next: any) =>
        res.status(error.status || 500).json({error: error.message}),
      );
      for (const endpoint of ['mark', 'ods', 'graphics/sync'])
        expect(
          (await request(app).get('/project/old/' + endpoint)).status,
        ).toBe(409);
      expect(
        (await request(app).post('/project/old/print').send({})).status,
      ).toBe(409);
      for (const endpoint of [
        'csv',
        'scores',
        'stats',
        'gradefiles',
        'static/data.json',
        'merged/all',
        'merged/firstpage',
        'zip/annotate',
        'annotated/1/0',
      ])
        expect(
          (await request(app).get('/project/old/' + endpoint)).status,
        ).toBe(200);
      expect(
        (
          await request(app)
            .post('/project/old/copy/content')
            .send({destinationProjectId: 'active'})
        ).status,
      ).toBe(200);
      expect(
        (
          await request(app)
            .post('/project/active/copy/content')
            .send({destinationProjectId: 'old'})
        ).status,
      ).toBe(409);
      for (const endpoint of ['rename', 'delete'])
        await request(app)
          .post('/project/old/' + endpoint)
          .expect(200);
      await request(app).post('/project/old/graphics/delete').expect(409);
      await redis.HSET('project:old:status', 'archiving', '1');
      for (const endpoint of ['rename', 'delete'])
        await request(app)
          .post('/project/old/' + endpoint)
          .expect(409);
      await redis.HSET('project:old:status', 'archiving', '0');
      await expect(
        lifecycle.operation(['old'], true, async () => {}),
      ).rejects.toThrow('archived');
    });
    it('does not rerun completed work after an audit failure', async () => {
      const jobs = new AdminJobs(store);
      const run = vi.fn(async () => ({saved: true}));
      jobs.register('example', run);
      const job = await jobs.enqueue('example', 'admin', 'exam');
      vi.spyOn(store, 'audit').mockRejectedValueOnce(
        new Error('Audit temporarily unavailable'),
      );
      await expect(jobs.tick()).rejects.toThrow(
        'Audit temporarily unavailable',
      );
      await jobs.tick();
      expect(run).toHaveBeenCalledTimes(1);
      expect((await jobs.list())[0].state).toBe('completed');
      expect(await redis.ZSCORE('amcui:admin:jobqueue', job.id)).toBeNull();
    });
    it('holds archiving until in-flight work drains', async () => {
      const lifecycle = new ProjectLifecycle(store, await temporary());
      const release = lifecycle.begin('exam');
      let drained = false;
      const waiting = lifecycle.drain('exam').then(() => {
        drained = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(drained).toBe(false);
      release();
      await waiting;
      expect(drained).toBe(true);
    });
    it('permits reading a published archive during cleanup retry and blocks writes', async () => {
      const root = await temporary();
      await fs.ensureDir(path.join(root, 'exam'));
      await fs.writeJson(path.join(root, 'exam/archive.json'), {
        version: 2,
        project: 'exam',
        archivedAt: 123,
        cleanupPending: true,
        files: [],
      });
      await redis.HSET('project:exam:status', 'archiving', '1');
      const lifecycle = new ProjectLifecycle(store, root);
      const app = express();
      app.use(express.json());
      app.use('/project/:project', lifecycle.middleware);
      app.all('/project/:project/*', (_req, res) => res.sendStatus(200));
      app.use((error: AdminError, _req: any, res: any, _next: any) =>
        res.status(error.status || 500).end(),
      );
      expect(
        (await request(app).get('/project/exam/archive/status')).status,
      ).toBe(200);
      expect(
        (
          await request(app)
            .post('/project/exam/copy/project')
            .send({project: 'copy'})
        ).status,
      ).toBe(409);
      expect(
        (await request(app).get('/project/exam/static/data/capture.sqlite'))
          .status,
      ).toBe(409);
    });
    it('retries failed email without exposing verification links in operational status', async () => {
      const sendMail = vi
        .fn()
        .mockRejectedValueOnce(new Error('SMTP failed'))
        .mockResolvedValue({});
      vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
        sendMail,
      } as any);
      const queue = new AdminMail(store, {
        AMCUI_SMTP_HOST: 'localhost',
        AMCUI_MAIL_FROM: 'admin@example.org',
        AMCUI_WEB_URL: 'https://example.org',
      });
      await queue.enqueue(
        'alice@example.org',
        'Verify',
        'secret-verification-link',
        'dedupe',
      );
      await queue.tick();
      expect((await queue.status()).failures).toHaveLength(1);
      expect(JSON.stringify(await queue.status())).not.toContain('secret');
      const [id] = await redis.ZRANGE('amcui:admin:mailqueue', 0, -1);
      await redis.ZADD('amcui:admin:mailqueue', {
        score: Date.now() - 1,
        value: id,
      });
      await queue.tick();
      expect((await queue.status()).pending).toBe(0);
      expect(await store.get('mail:' + id)).toMatchObject({
        sentAt: expect.any(Number),
      });
    });
    it('does not include password or authenticator secrets in user inventory', async () => {
      await seed('alice');
      const text = JSON.stringify(await accounts.list());
      expect(text).not.toContain('private');
      expect(text).not.toContain('password');
      const key =
        'account:' + createHash('sha256').update('alice').digest('hex');
      await store.set(key, {
        username: 'alice',
        status: 'active',
        sessionVersion: 0,
        verificationHash: 'private-token',
      });
      expect(JSON.stringify(await accounts.list())).not.toContain(
        'private-token',
      );
    });
  },
);
