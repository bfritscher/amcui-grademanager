import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as sync from 'y-protocols/sync';
import { useApiStore } from '@/stores/api';
import { createSection, putEntity, readExam } from '@amcui/exam-core';
import { useExamStore } from '@/stores/exam';
import GradeService from '@/services/grade';
const notifications = vi.hoisted(() => ({
  handlers: {} as Record<string, (...args: any[]) => void>
}));

vi.mock('@/stores/store', () => ({
  useStore: () => ({ token: 'test-token', user: { username: 'teacher' } })
}));
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/router', () => ({ default: { push: vi.fn() } }));
vi.mock('socket.io-client', () => ({
  default: () => ({
    on: vi.fn((event: string, handler: (...args: any[]) => void) => {
      notifications.handlers[event] = handler;
    }),
    disconnect: vi.fn()
  })
}));
vi.mock('@sentry/vue', () => ({ setUser: vi.fn(), setContext: vi.fn() }));
vi.mock('@/components/ProgressDialog.vue', () => ({ default: {} }));
vi.mock('quasar', () => ({
  Dialog: { create: () => ({ onDismiss: vi.fn() }) },
  Notify: { create: vi.fn() }
}));

// Use the real Yjs provider and synchronization protocol, with a controllable
// transport that can reject connections while the project is being archived.
class TestWebSocket {
  static OPEN = 1;
  static instances: TestWebSocket[] = [];
  OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: { data: Uint8Array }) => void) | null = null;
  send = vi.fn();
  constructor() {
    TestWebSocket.instances.push(this);
  }
  open(server: Y.Doc) {
    this.readyState = this.OPEN;
    this.onopen?.();
    const reply = encoding.createEncoder();
    encoding.writeVarUint(reply, 0);
    sync.writeSyncStep2(reply, server);
    this.onmessage?.({ data: encoding.toUint8Array(reply) });
  }
  close(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  reject() {
    this.onerror?.(new Event('error'));
    this.close();
  }
}

let api: ReturnType<typeof useApiStore>;
let server: Y.Doc;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', TestWebSocket);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  TestWebSocket.instances = [];
  notifications.handlers = {};
  (window as any).AMCUI_API = '/api';
  setActivePinia(createPinia());
  api = useApiStore();
  vi.spyOn(api.$http, 'get').mockResolvedValue({ data: { status: { locked: '0' } } });
  server = new Y.Doc();
  server.getMap('exam').set('title', 'Printed exam');
});
afterEach(() => {
  api.unloadProject();
  api.$dispose();
  server.destroy();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('resumes editor synchronization after an archive lock rejects a reconnect', async () => {
  api.loadProject('exam');
  TestWebSocket.instances[0].open(server);
  expect(api.yjsSynced).toBe(true);
  const document = api.getYdoc();
  TestWebSocket.instances[0].close(1012);
  expect(api.yjsSynced).toBe(false);
  await vi.advanceTimersByTimeAsync(200);
  TestWebSocket.instances[1].reject();
  document.getMap('exam').set('draft', 'Retained while reconnecting');
  expect(api.logs.connecting.code).toBe(1);
  await vi.advanceTimersByTimeAsync(400);
  expect(TestWebSocket.instances).toHaveLength(3);
  TestWebSocket.instances[2].open(server);
  expect(api.yjsSynced).toBe(true);
  expect(api.getYdoc()).toBe(document);
  expect(document.getMap('exam').get('draft')).toBe('Retained while reconnecting');
  expect(api.logs.connecting).toMatchObject({ code: 0, err: '' });
});

it('stops retrying when the user leaves the project', async () => {
  api.loadProject('exam');
  TestWebSocket.instances[0].reject();
  api.unloadProject();
  await vi.advanceTimersByTimeAsync(1000);
  expect(TestWebSocket.instances).toHaveLength(1);
  expect(api.yjsSynced).toBe(false);
});

it('loads an archived exam in the normal store without collaboration or writes', async () => {
  putEntity(server, 'sections', createSection());
  const snapshot = readExam(server);
  const exam = useExamStore();
  vi.mocked(api.$http.get).mockResolvedValue({ data: snapshot });
  const post = vi.spyOn(api.$http, 'post').mockResolvedValue({ data: {} });
  api.loadProject('exam', { users: [], options: {}, status: { locked: '0', archived: '123' } });
  await vi.advanceTimersByTimeAsync(0);
  expect(TestWebSocket.instances).toHaveLength(0);
  expect(api.isReadOnly).toBe(true);
  expect(api.projectReady).toBe(true);
  expect(api.yjsSynced).toBe(false);
  expect(exam.exam.sections).toEqual(snapshot.sections);
  expect(() => exam.updateSection(exam.exam.sections[0]!, { title: 'Changed' })).toThrow(
    'read-only'
  );
  exam.preview();
  await api.saveOptions();
  expect(post).not.toHaveBeenCalled();
  expect(api.$http.get).toHaveBeenCalledWith('/api/project/exam/static/data.json');
  api.unloadProject();
  expect(api.isReadOnly).toBe(false);
  expect(api.projectReady).toBe(false);
});

it('allows archived project management but blocks nested deletes and changes during archiving', async () => {
  api.loadProject('exam', { users: [], options: {}, status: { locked: '0', archived: '123' } });
  const adapter = vi.fn(async (config) => ({
    config,
    data: 'renamed',
    headers: {},
    status: 200,
    statusText: 'OK'
  }));
  api.$http.defaults.adapter = adapter;
  await expect(api.renameProject('renamed')).resolves.toBe('renamed');
  await api.deleteProject();
  await expect(api.$http.post('/api/project/exam/graphics/delete')).rejects.toThrow('read-only');
  api.options.status.archiving = '1';
  await expect(api.renameProject('again')).rejects.toThrow('read-only');
  await expect(api.deleteProject()).rejects.toThrow('read-only');
  expect(adapter).toHaveBeenCalledTimes(2);
});

it('stops reconnecting when an open project is archived and resumes if validation fails', async () => {
  api.loadProject('exam', { users: [], options: {}, status: { locked: '0' } });
  TestWebSocket.instances[0]!.open(server);
  notifications.handlers['update:status']!({ locked: '0', archiving: '1' });
  await vi.advanceTimersByTimeAsync(2000);
  expect(api.isReadOnly).toBe(true);
  expect(api.projectReady).toBe(true);
  expect(TestWebSocket.instances).toHaveLength(1);
  notifications.handlers['update:status']!({ locked: '0', archiving: '0' });
  await vi.advanceTimersByTimeAsync(0);
  expect(api.isReadOnly).toBe(false);
  expect(TestWebSocket.instances).toHaveLength(2);
});

it('loads saved grades and leading-zero IDs without recalculation, defaults or autosave', async () => {
  api.loadProject('exam', { users: [], options: {}, status: { locked: '0', archiving: '1' } });
  api.options.status = { locked: '0', archived: '123' };
  vi.mocked(api.$http.get).mockImplementation(async (url) => ({
    data: url.endsWith('/csv')
      ? 'id,name,Total,Grade,FinalGrade\n00123,Alice,8,4.2,4.8\n'
      : url.endsWith('/scores')
        ? [
            {
              id: '00123',
              student: 1,
              copy: 0,
              question: 1,
              title: 'Q1',
              score: 8,
              max: 10,
              page: 1
            }
          ]
        : []
  }));
  const post = vi.spyOn(api.$http, 'post').mockResolvedValue({ data: {} });
  const service = new GradeService();
  service.loadData();
  await vi.advanceTimersByTimeAsync(5000);
  expect(service.grade.students.data[0]).toMatchObject({
    id: '00123',
    Total: 8,
    Grade: 4.2,
    FinalGrade: 4.8
  });
  expect(service.grade.scores['00123']?.questions).toEqual({ Q1: 8 });
  expect(api.options.options).toEqual({});
  expect(post).not.toHaveBeenCalled();
});

it('loads the saved exam when entering during cleanup and receiving completion after a restart', async () => {
  putEntity(server, 'sections', createSection());
  vi.mocked(api.$http.get).mockResolvedValue({ data: readExam(server) });
  api.loadProject('exam', {
    users: [],
    options: {},
    status: { locked: '0', archived: '123', archiving: '1' }
  });
  expect(api.projectReady).toBe(false);
  notifications.handlers['update:status']!({ locked: '0', archived: '123', archiving: '0' });
  await vi.advanceTimersByTimeAsync(0);
  expect(api.projectReady).toBe(true);
  expect(TestWebSocket.instances).toHaveLength(0);
});
