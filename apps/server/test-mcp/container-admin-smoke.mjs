// Run inside the disposable server container, with no production data mounts.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import fs from 'fs-extra';
import bcrypt from 'bcrypt';
import {createClient} from 'redis';
import ACL from 'acl2';
import {PDFDocument} from 'pdf-lib';
import {DatabaseSync} from 'node:sqlite';
import * as Y from 'yjs';
import {createSection, putEntity, readExam} from '@amcui/exam-core';

const root = process.env.AMCUI_PROJECTS_DIR;
assert(
  root?.startsWith('/tmp/amcui-smoke-'),
  'Disposable project directory required',
);
const base = 'http://127.0.0.1:9001';
const username = 'admin-smoke-' + randomUUID();
const project = 'archive-smoke-' + randomUUID();
const copy = project + '-copy';
const renamed = project + '-renamed';
const redis = await createClient({url: 'redis://redis:6379'}).connect();
const acl = new ACL(new ACL.redisBackend({redis, prefix: 'acl'}));
let jwt;
async function http(route, body, expected = 200) {
  const response = await fetch(base + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(jwt ? {Authorization: 'Bearer ' + jwt} : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, expected, route + ': ' + text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
async function job(id) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const row = (await http('/admin/jobs')).find((row) => row.id === id);
    if (['failed', 'completed'].includes(row?.state)) {
      assert.equal(row.state, 'completed', row.error);
      return row;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('Job timed out');
}
try {
  const password = randomUUID();
  await redis.SET(
    'user:' + username,
    JSON.stringify({username, password: await bcrypt.hash(password, 4)}),
  );
  await acl.addUserRoles(username, ['admin', project]);
  await acl.allow(project, '/project/' + project, 'admin');
  jwt = (await http('/login', {username, password})).token;
  const previous = jwt;
  const enrollment = await http('/profile/addAuthenticator', {
    password,
    label: 'test-mfa',
  });
  jwt = enrollment.token;
  assert(enrollment.qrCodeDataUrl);
  assert(jwt !== previous);
  const revoked = await fetch(base + '/admin/metrics', {
    headers: {Authorization: 'Bearer ' + previous},
  });
  assert.equal(revoked.status, 401);
  assert(
    !JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString())
      .authenticators[0].secret,
  );
  jwt = (
    await http('/profile/removeMFA', {
      password,
      label: 'test-mfa',
      type: 'authenticator',
    })
  ).token;
  await http('/login', {username: {}, password}, 400);
  await http('/');
  const folder = path.join(root, project);
  for (const name of [
    'data',
    'scans',
    'out',
    'cr/corrections/pdf',
    'src/graphics',
    '.git',
  ])
    await fs.ensureDir(path.join(folder, name));
  await fs.writeFile(
    path.join(folder, 'options.xml'),
    '<project><doc_question>sujet.pdf</doc_question><note_min>1</note_min><note_max>6</note_max><note_grain>0.1</note_grain><points_max>10</points_max><final_grade_formula>row.Grade</final_grade_formula></project>',
  );
  await fs.writeFile(
    path.join(folder, 'students.csv'),
    'id,name,Total,Grade,FinalGrade\n00123,Example Student,8,5,5\n',
  );
  const source = String.raw`\documentclass[a4paper]{article}
\usepackage[utf8]{inputenc}
\usepackage[T1]{fontenc}
\usepackage{automultiplechoice}
\begin{document}
\exemplaire{1}{
\begin{question}{Q1}What is 2 + 2?
\begin{reponses}\bonne{4}\mauvaise{5}\end{reponses}
\end{question}}
\end{document}`;
  await fs.writeFile(path.join(folder, 'source.tex'), source);
  await fs.ensureDir(path.join(folder, 'out/render-data'));
  execFileSync(
    'auto-multiple-choice',
    [
      'prepare',
      '--with',
      'pdflatex',
      '--filter',
      'latex',
      '--out-corrige',
      'out/sujet.pdf',
      '--mode',
      'k',
      '--n-copies',
      '1',
      'source.tex',
      '--data',
      path.join(folder, 'out/render-data'),
    ],
    {cwd: folder, timeout: 60000},
  );
  // Use the installed AMC modules to create and upgrade the actual database schemas.
  execFileSync('perl', [
    '-MAMC::Data',
    '-e',
    'my $data = AMC::Data->new($ARGV[0]); for my $name (qw(capture scoring association layout report)) { $data->module($name); } $data->disconnect;',
    path.join(folder, 'data'),
  ]);
  const records = {
    capture:
      "INSERT INTO capture_page(student,page,copy,src,timestamp_auto,timestamp_manual,timestamp_annotate) VALUES(1,1,0,'%PROJET/scans/a.png',10,10,0); INSERT OR REPLACE INTO capture_variables(name,value) VALUES('annotate_source_change','15'); INSERT INTO capture_zone(imagedata,student,copy,type,id_a,id_b,manual,black,total) VALUES(zeroblob(2000000),1,0,4,1,1,-1,100,100);",
    scoring:
      "INSERT INTO scoring_score(student,copy,question,score,max,why) VALUES(1,0,1,8,10,''); INSERT INTO scoring_title(question,title) VALUES(1,'Q1'); INSERT INTO scoring_question(student,question,indicative,type,strategy) VALUES(1,1,0,1,''); INSERT INTO scoring_answer(student,question,answer,correct) VALUES(1,1,1,1);",
    association:
      "INSERT INTO association_association(student,copy,manual,auto) VALUES(1,0,NULL,'00123');",
    layout: 'INSERT INTO layout_box(student,page,question) VALUES(1,1,1);',
    report:
      "INSERT INTO report_student(student,copy,file,type,timestamp) VALUES(1,0,'student.pdf',1,20); INSERT OR REPLACE INTO report_directory(type,directory) VALUES(1,'cr/corrections/pdf');",
  };
  for (const [name, sql] of Object.entries(records)) {
    const db = new DatabaseSync(path.join(folder, 'data', name + '.sqlite'));
    db.exec(sql);
    db.close();
  }
  const bytes = await fs.readFile(path.join(folder, 'out/sujet.pdf'));
  await fs.writeFile(
    path.join(folder, 'cr/corrections/pdf/student.pdf'),
    bytes,
  );
  await fs.writeFile(path.join(folder, 'scans/a.png'), 'synthetic scan');
  await fs.writeFile(path.join(folder, '.git/history'), 'history');
  const doc = new Y.Doc();
  doc.getText('source').insert(0, source);
  putEntity(doc, 'sections', createSection());
  await fs.writeJson(path.join(folder, 'data.json'), readExam(doc));
  doc.destroy();
  const measured = await http('/admin/inventory', {project}, 202);
  await job(measured.id);
  const preview = await http(
    '/admin/project/' + project + '/archive/preview',
    {},
  );
  assert(preview.bytes > 2000000);
  const beforeScores = await http('/project/' + project + '/scores');
  const beforeStats = await http('/project/' + project + '/stats');
  await http('/project/' + project + '/gradefiles', [
    {name: 'Imported grades', data: [{id: '00123', bonus: 1}]},
  ]);
  const member = username + '-teacher';
  await redis.SET(
    'user:' + member,
    JSON.stringify({
      username: member,
      password: await bcrypt.hash(password, 4),
    }),
  );
  await acl.addUserRoles(member, [project]);
  const adminJwt = jwt;
  jwt = (await http('/login', {username: member, password})).token;
  await http('/admin/jobs', undefined, 403);
  const queued = await http('/project/' + project + '/archive', {}, 202);
  assert.equal(
    (await http('/project/' + project + '/archive/status')).job.id,
    queued.id,
  );
  jwt = adminJwt;
  const result = await job(queued.id);
  assert(result.result.reclaimedBytes > 1000000);
  const savedCsv = await http('/project/' + project + '/csv');
  assert(savedCsv.includes('00123,Example Student,8,5,5'));
  const archiveStatus = await http('/project/' + project + '/archive/status');
  assert.equal(archiveStatus.state, 'archived');
  assert.equal(archiveStatus.cleanupPending, false);
  for (const name of [
    'data/capture.sqlite',
    'data/scoring.sqlite',
    'cr/corrections/pdf/student.pdf',
  ])
    assert.equal(await fs.pathExists(path.join(folder, name)), true);
  const compacted = new DatabaseSync(path.join(folder, 'data/capture.sqlite'));
  assert.equal(
    compacted.prepare('SELECT length(imagedata) bytes FROM capture_zone').get()
      .bytes,
    0,
  );
  compacted.close();
  assert.deepEqual(await http('/project/' + project + '/scores'), beforeScores);
  assert.deepEqual(await http('/project/' + project + '/stats'), beforeStats);
  assert.equal(
    (await http('/project/' + project + '/gradefiles'))[0].name,
    'Imported grades',
  );
  assert(
    (await http('/project/' + project + '/static/data.json')).sections.length,
  );
  for (const name of ['scans', '.git'])
    assert.equal(await fs.pathExists(path.join(folder, name)), false);
  await http('/project/' + project + '/print', {}, 409);
  await http('/project/' + project + '/mark', undefined, 409);
  for (const mode of ['all', 'firstpage']) {
    const response = await fetch(
      base + '/project/' + project + '/merged/' + mode,
      {
        headers: {Authorization: 'Bearer ' + jwt},
      },
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^application\/pdf/);
    assert.equal(
      (await PDFDocument.load(await response.arrayBuffer())).getPageCount(),
      1,
    );
  }
  assert.deepEqual(await fs.readdir(path.join(folder, 'cr/corrections')), [
    'pdf',
  ]);
  for (const endpoint of ['zip/annotate', 'annotated/1/0']) {
    const response = await fetch(
      base + '/project/' + project + '/' + endpoint,
      {headers: {Authorization: 'Bearer ' + jwt}},
    );
    assert.equal(response.status, 200, endpoint);
    assert((await response.arrayBuffer()).byteLength > 100);
  }
  await http('/project/' + project + '/copy/project', {project: copy});
  assert.equal(
    (await http('/project/' + copy + '/options')).status.archived,
    undefined,
  );
  assert(
    !(
      await fs.readFile(path.join(root, copy, 'students.csv'), 'utf8')
    ).includes('Example Student'),
  );
  assert.equal(
    await http('/project/' + project + '/rename', {name: renamed}),
    renamed,
  );
  assert.equal(
    (await http('/project/' + renamed + '/archive/status')).state,
    'archived',
  );
  await http('/project/' + renamed + '/mark', undefined, 409);
  await http('/project/' + renamed + '/delete', {});
  assert.equal(await fs.pathExists(path.join(root, renamed)), false);
  await http('/project/' + copy + '/delete', {});
  await http('/admin/user/' + username + '/state', {status: 'disabled'}, 409); // Last administrator is protected.
  console.log(
    'PASS: full HTTP admin inventory → verified archive worker → normal grades/PDF → grading blocked → fresh copy → cleanup; malformed login and last-admin protection',
  );
} finally {
  if (jwt) {
    await http('/admin/project/' + renamed + '/delete', {}).catch(() => {});
    await http('/admin/project/' + project + '/delete', {}).catch(() => {});
    await http('/project/' + copy + '/delete', {}).catch(() => {});
  }
  for (const role of await acl.userRoles(username))
    await acl.removeUserRoles(username, role);
  await redis.DEL('user:' + username);
  await redis.quit();
}
