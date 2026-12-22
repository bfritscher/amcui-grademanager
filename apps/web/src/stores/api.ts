import axios from 'axios';
import { replaceExam, type CopyRequest } from '@amcui/exam-core';
import Papa from 'papaparse';
import io from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import type { Project, ExamData, Page, PageZone, Options, Graphics } from '../components/models';
import { useStore } from '@/stores/store';
import { useRouter } from 'vue-router';
import { Dialog, Notify } from 'quasar';
import ProgressDialog from '../components/ProgressDialog.vue';
import * as Sentry from '@sentry/vue';
import { defineStore } from 'pinia';
import { computed, nextTick, ref } from 'vue';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { type Awareness } from 'y-protocols/awareness';

export const useApiStore = defineStore('api', () => {
  const router = useRouter();
  const store = useStore();

  const API_URL = ref((window as any).AMCUI_API);

  const PROJECT_URL = ref('');
  const project = ref('');
  const options = ref<Options>({
    users: [],
    options: {},
    status: {
      locked: '0'
    }
  });

  const replaceUnicodeErrorWithText = ref(false);

  const connected = ref<Record<string, { username: string; colorIndex: number }>>({});
  const yjsSynced = ref(false);
  const projectReady = ref(false);
  const isReadOnly = computed(
    () => !!options.value.status.archived || options.value.status.archiving === '1'
  );
  const logs = ref<any>({});
  const sortedLogs = ref<any>([]);
  const typeOfScan = ref([
    { value: '0', label: 'Different answer sheets' },
    { value: '1', label: 'Some answer sheets were photocopied' }
  ]);
  let socket: Socket | null = null;
  const isProgressDialog = ref(false);
  const $http = ref(axios.create());
  $http.value.interceptors.request.use((config) => {
    if (config && config.headers && store.token) {
      config.headers.Authorization = `Bearer ${store.token}`;
    }
    const url = String(config.url || '');
    if (
      project.value &&
      isReadOnly.value &&
      url.startsWith(PROJECT_URL.value + '/') &&
      !['get', 'head'].includes(String(config.method || 'get').toLowerCase()) &&
      !(
        config.method === 'post' &&
        options.value.status.archiving !== '1' &&
        ['/rename', '/delete'].includes(url.slice(PROJECT_URL.value.length))
      ) &&
      !/\/(copy\/(project|content|graphics|codes)|archive(?:\/preview)?)$/.test(url)
    )
      return Promise.reject(new Error('This project is archived and read-only'));
    return config;
  });
  $http.value.interceptors.response.use(
    (response: any) => {
      if (response.data && response.data.token) {
        store.setToken(response.data.token);
      }
      return response;
    },
    (error) => {
      if (error?.response?.status === 401) {
        store.logout();
      }
      return Promise.reject(error);
    }
  );

  function showProgressDialog() {
    if (isProgressDialog.value) return;
    isProgressDialog.value = true;
    Dialog.create({
      component: ProgressDialog,
      persistent: true,
      noEscDismiss: true,
      noBackdropDismiss: true
    }).onDismiss(() => {
      isProgressDialog.value = false;
    });
  }

  function newLog(name: string) {
    logs.value[name] = {
      msg: name,
      log: '',
      err: '',
      progress: 0,
      start: new Date()
    };
    sortedLogs.value.unshift(logs.value[name]);
    return logs.value[name];
  }

  function getLog(name: string) {
    if (!logs.value.hasOwnProperty(name)) {
      newLog(name);
    }
    return logs.value[name];
  }

  function loadOptions() {
    const name = project.value;
    return $http.value.get(API_URL.value + '/project/' + name + '/options').then(async (r) => {
      if (name !== project.value) return;
      const data: any = r.data;
      options.value.users = data.users || [];
      options.value.users.sort();
      options.value.options = data.options || {};
      await applyProjectStatus(Object.assign({ locked: '0' }, data.status));
      if (options.value.status.locked != '0') {
        showProgressDialog();
      }
    });
  }

  let ydoc: Y.Doc | undefined;
  let awareness: Awareness | undefined;
  let yjsProvider: WebsocketProvider | undefined;
  let allClientIds: number[] = [];
  let frozenGeneration = 0;
  const awarenessIndex = ref<any>({});

  // new yjs connection
  function connectYjs(projectName: string) {
    console.time('connectYjs');
    allClientIds = []; // used for colors of connections
    let origin = '';
    let path = '/ws';
    if (API_URL.value.startsWith('http')) {
      const url = new URL(API_URL.value);
      origin = url.origin;
      if (url.pathname !== '/') {
        path = url.pathname + path;
      }
    } else {
      origin = window.location.origin;
      path = API_URL.value + path;
    }
    ydoc = new Y.Doc();
    yjsProvider = new WebsocketProvider(origin.replace('http', 'ws') + path, projectName, ydoc, {
      params: {
        access_token: store.token || ''
      }
    });
    yjsProvider.on('sync', function (isSynced: boolean) {
      yjsSynced.value = isSynced;
      projectReady.value = isSynced;
      if (isSynced) {
        const log = getLog('connecting');
        log.end = new Date();
        log.progress = 1;
        log.code = 0;
        log.err = '';
      }
    });
    yjsProvider.on('connection-error', (WSErrorEvent: any) => {
      // Keep automatic retries enabled during temporary project maintenance.
      if (isReadOnly.value) return;
      void loadOptions().catch(() => {});
      console.error('connection-error', WSErrorEvent);
      const log = getLog('connecting');
      log.end = new Date();
      log.progress = 1;
      log.code = 1;
      log.err =
        'Socket connection error, retrying. Check firewall or project permissions if it persists.';
      options.value.status.locked = '0';
      showProgressDialog();
    });

    const currentAwareness = yjsProvider.awareness;
    awareness = currentAwareness;
    currentAwareness.on('change', ({ added }: { added: any }) => {
      added.forEach((clientId: number) => {
        if (!allClientIds.includes(clientId)) {
          allClientIds.push(clientId);
        }
      });
      if (!allClientIds.includes(currentAwareness?.clientID)) {
        allClientIds.push(currentAwareness?.clientID);
      }
      const index: any = {};
      const all: {
        [key: string]: { username: string; colorIndex: number };
      } = {};
      currentAwareness.getStates().forEach((value, key) => {
        value.user.colorIndex = getColorIndex(key);
        all[key] = value.user;
        if (key !== currentAwareness?.clientID) {
          value.location?.forEach((location: string) => {
            if (!index.hasOwnProperty(location)) {
              index[location] = [];
            }
            index[location].push({
              id: key,
              ...value
            });
          });
        }
      });
      awarenessIndex.value = index;
      connected.value = all;
    });
    currentAwareness.setLocalStateField('user', {
      username: store.user?.username
    });
    console.timeEnd('connectYjs');
  }

  async function loadFrozenProject(name: string) {
    const generation = ++frozenGeneration;
    const response = await $http.value.get(
      API_URL.value + '/project/' + encodeURIComponent(name) + '/static/data.json'
    );
    if (generation !== frozenGeneration || project.value !== name || !isReadOnly.value) return;
    projectReady.value = false;
    await nextTick();
    if (generation !== frozenGeneration || project.value !== name || !isReadOnly.value) return;
    ydoc?.destroy();
    ydoc = new Y.Doc();
    replaceExam(ydoc, response.data, 'archive');
    projectReady.value = true;
  }

  async function applyProjectStatus(status: Options['status']) {
    const wasReadOnly = isReadOnly.value;
    const wasArchived = options.value.status.archived;
    options.value.status = status;
    if (isReadOnly.value) {
      yjsProvider?.destroy();
      yjsProvider = undefined;
      yjsSynced.value = false;
      connected.value = {};
      awarenessIndex.value = {};
      if (ydoc) projectReady.value = true;
      if (status.archived && status.archiving !== '1' && (!wasArchived || !projectReady.value))
        await loadFrozenProject(project.value);
    } else if (wasReadOnly && project.value) {
      projectReady.value = false;
      ydoc?.destroy();
      connectYjs(project.value);
    }
  }

  function getColorIndex(id: number) {
    // fix bug where we sometimes get string
    id = parseInt(String(id), 10);
    return allClientIds.indexOf(id) % 5;
  }

  function setAwarenessLocation(locations: string[]) {
    if (!isReadOnly.value && awareness) awareness.setLocalStateField('location', locations);
  }

  function addAwarenessLocation(location: string, removeRegex?: RegExp) {
    if (isReadOnly.value || !awareness) return;
    let locations = awareness.getLocalState()?.location || [];
    if (removeRegex) {
      locations = locations.filter((l: string) => !removeRegex.test(l));
    }
    locations.push(location);
    setAwarenessLocation(locations);
  }

  function removeAwarenessLocation(location: string) {
    if (isReadOnly.value || !awareness) return;
    const locations = awareness.getLocalState()?.location || [];
    const index = locations.indexOf(location);
    if (index > -1) {
      locations.splice(index, 1);
    }
    setAwarenessLocation(locations);
  }

  function unloadProject() {
    if (yjsSynced.value) {
      setAwarenessLocation([]);
    }
    if (yjsProvider) {
      yjsProvider.destroy();
    }
    if (ydoc) {
      ydoc.destroy();
    }
    if (socket) {
      socket.disconnect();
    }
    frozenGeneration++;
    ydoc = undefined;
    yjsProvider = undefined;
    awareness = undefined;
    yjsSynced.value = false;
    projectReady.value = false;
    connected.value = {};
    awarenessIndex.value = {};
    project.value = '';
    PROJECT_URL.value = '';
    options.value = { users: [], options: {}, status: { locked: '0' } };
  }

  window.addEventListener('beforeunload', () => {
    unloadProject();
  });

  return {
    replaceUnicodeErrorWithText,
    getYdoc() {
      return ydoc!;
    },
    yjsSynced,
    projectReady,
    isReadOnly,
    awarenessIndex,
    setAwarenessLocation,
    addAwarenessLocation,
    removeAwarenessLocation,
    typeOfScan,
    project,
    options,
    connected,
    getColorIndex,
    PROJECT_URL,
    URL: API_URL,
    logs,
    sortedLogs,
    $http,
    getVersion() {
      return $http.value.get(API_URL.value).then((r: any) => r.data.sha);
    },
    getTemplates() {
      return $http.value.get(API_URL.value + '/templates').then((r: any) => r.data);
    },
    getProjectList() {
      return $http.value.get(API_URL.value + '/project/list').then((r: any) => {
        const list: Project[] = r.data;
        list.sort((a, b) => {
          return a.project > b.project ? 1 : -1;
        });
        const projectsIndex = {} as { [key: string]: Project };
        const projects = list.map((item: Project) => {
          item.prefix = item.project.split('-')[0];
          projectsIndex[item.project] = item;
          return item;
        });
        store.setProjects(projects);
        $http.value.get(API_URL.value + '/project/recent').then((r: any) => {
          const list: string[] = r.data;
          const projectsRecent: Project[] = [];
          list.forEach((key) => {
            if (projectsIndex.hasOwnProperty(key)) {
              projectsRecent.push(projectsIndex[key]);
            }
          });
          store.setProjectsRecent(projectsRecent);
        });
      });
    },
    createProject(project: string) {
      return $http.value.post(API_URL.value + '/project/create', { project: project });
    },
    newLog,
    getLog,
    getDownloadZipURL() {
      return API_URL.value + '/project/' + project.value + '/zip/pdf?token=' + store.token;
    },
    getAnnotatedURL(student: number, copy: number) {
      return (
        PROJECT_URL.value +
        '/annotated/' +
        student +
        '/' +
        copy +
        '?token=' +
        encodeURIComponent(store.token || '')
      );
    },
    getAnnotateZipURL() {
      return API_URL.value + '/project/' + project.value + '/zip/annotate?token=' + store.token;
    },
    getAnnotateMergedURL() {
      return API_URL.value + '/project/' + project.value + '/merged/all?token=' + store.token;
    },
    getAnnotateMergedFirstPageURL() {
      return API_URL.value + '/project/' + project.value + '/merged/firstpage?token=' + store.token;
    },
    getStaticFileURL(file: string) {
      return (
        API_URL.value + '/project/' + project.value + '/static/' + file + '?token=' + store.token
      );
    },
    getStaticFileContent(file: string) {
      return $http.value
        .get(API_URL.value + '/project/' + project.value + '/static/' + file)
        .then((r) => r.data);
    },
    loadTemplate(name: string) {
      return $http.value
        .post(API_URL.value + '/project/' + project.value + '/copy/template', {
          template: name
        })
        .then((response: any) => response.data as string);
    },
    loadProject(projectName: string, initialOptions?: Options) {
      if (project.value === projectName) return;
      Sentry.setUser({ username: store.user?.username });
      Sentry.setContext('project', {
        name: projectName
      });

      unloadProject();

      options.value = initialOptions || { users: [], options: {}, status: { locked: '0' } };
      project.value = projectName;
      PROJECT_URL.value = `${API_URL.value}/project/${project.value}`;
      newLog('connecting');

      let origin = '';
      let path = '/socket.io/';
      if (API_URL.value.startsWith('http')) {
        const url = new URL(API_URL.value);
        origin = url.origin;
        if (url.pathname !== '/') {
          path = url.pathname + path;
        }
      } else {
        origin = window.location.origin;
        path = API_URL.value + path;
      }
      socket = io(origin, {
        auth: { token: `Bearer ${store.token}` },
        path: path
      });

      if (!initialOptions) void loadOptions().catch(() => {});
      if (!isReadOnly.value) connectYjs(projectName);
      else if (options.value.status.archived && options.value.status.archiving !== '1')
        void loadFrozenProject(projectName).catch(() =>
          Notify.create({ type: 'negative', message: 'Unable to load archived exam' })
        );
      socket.on('update:status', (status: Options['status']) => {
        void applyProjectStatus(status).catch(() =>
          Notify.create({ type: 'negative', message: 'Unable to reload project' })
        );
      });

      // legacy channel for logs
      socket.on('connect', () => {
        void loadOptions().catch(() => {});
        const log = getLog('connecting');
        log.end = new Date();
        log.progress = 1;
        socket?.emit('listen', project.value);
      });

      socket.on('connect_error', () => {
        const log = getLog('connecting');
        log.end = new Date();
        log.progress = 1;
        log.code = 1;
        log.err = 'Socket connection error, retrying, check firewall.';
        options.value.status.locked = '0';
        showProgressDialog();
      });

      socket.on('reconnect_failed', (error: any) => {
        Notify.create({
          type: 'negative',
          message: 'Error reconnecting socket!',
          position: 'top-right'
        });
        console.log('socket error:', error);
      });

      socket.on('update:options', (optionsUpdate: any) => {
        options.value.options = optionsUpdate;
      });

      let logLocal;

      socket.on('log', (log: any) => {
        if (log.action === 'start') {
          logLocal = newLog(log.msg as string);
          logLocal.command = log.command;
          logLocal.params = log.params;

          if (log.command === 'getimages') {
            showProgressDialog();
          }
        } else {
          // ensure a log exists if joining after start
          logLocal = getLog(log.msg as string);
        }

        if (log.action === 'log') {
          const regex = /===<.*?>=\+(.*)/g;
          const match = regex.exec(log.data as string);

          if (match) {
            logLocal.progress += parseFloat(match[1]);
          } else {
            logLocal.log += log.data + '\n';
            if (log.command === 'prepare') {
              logLocal.progress += 0.001;
            }
            if (log.command === 'prepare') {
              logLocal.progress += 0.01;
            }
          }
        }

        if (log.action === 'err') {
          logs.value[log.msg].err += log.data;
        }

        if (log.action === 'end') {
          logLocal.code = log.code;
          logLocal.progress = 1;
          logLocal.end = new Date();
          if (log.code > 0) {
            options.value.status.locked = '0';
            if (log.msg !== 'preview') {
              showProgressDialog();
            }
          }
        }
      });

      let printTimer: any;
      socket.on('print', (event: any) => {
        if (event.action === 'start') {
          sortedLogs.value = [];
          logs.value = {};
          printTimer = new Date();
          options.value.status.locked = '1';
          options.value.status.printed = undefined;
          showProgressDialog();
        }
        if (event.action === 'end') {
          const log = {
            start: printTimer,
            end: new Date(),
            command: 'print',
            msg: 'printing done',
            log: event.pdfs.join('\n'),
            progress: 1
          };
          sortedLogs.value.unshift(log);
          logs.value['printing done'] = log;
          options.value.status.locked = '0';
          options.value.status.printed = new Date().getTime().toString();
        }
      });

      let annotateTimer: any;
      socket.on('annotate', (event: any) => {
        if (event.action === 'start') {
          sortedLogs.value = [];
          logs.value = {};
          annotateTimer = new Date();
          options.value.status.locked = '1';
          options.value.status.annotated = undefined;
          showProgressDialog();
        }
        if (event.action === 'end') {
          const log = {
            start: annotateTimer,
            end: new Date(),
            command: 'print',
            msg: 'annotating done',
            log: '',
            type: event.type,
            file: event.file,
            progress: 1
          };
          sortedLogs.value.unshift(log);
          logs.value['annotating done'] = log;
          options.value.status.locked = '0';
          options.value.status.annotated = new Date().getTime().toString();
        }
      });
    },
    unloadProject,
    showProgressDialog,
    loadOptions,
    saveOptions() {
      if (isReadOnly.value) return Promise.resolve();
      return $http.value.post(API_URL.value + '/project/' + project.value + '/options', {
        options: options.value.options
      });
    },
    deleteGraphics(graphics: { id: string; name: string }) {
      return $http.value.post(API_URL.value + '/project/' + project.value + '/graphics/delete', {
        id: graphics.id,
        filename: graphics.name
      });
    },
    uploadGraphics(graphics: Graphics, file: File, excalidraw?: string) {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('id', graphics.id);
      if (graphics.name.endsWith('.excalidraw') && excalidraw) {
        formData.append('excalidraw', excalidraw);
      }
      return $http.value.post(
        API_URL.value + '/project/' + project.value + '/upload/graphics',
        formData
      );
    },
    preview(data: ExamData, setReplaceUnicodeErrorWithText: boolean = false) {
      if (isReadOnly.value) return;
      replaceUnicodeErrorWithText.value = setReplaceUnicodeErrorWithText;
      if (setReplaceUnicodeErrorWithText) {
        // Add Unicode suppression commands to the LaTeX preamble
        const unicodeSuppressionCommands = `
% Unicode error suppression - replaces unsupported characters with red markers
\\makeatletter
\\def\\UTFviii@undefined@err#1{{\\color{red}[unsupported character]}}
\\makeatother
`;

        // Create new data with suppression commands prepended to source
        data = {
          ...data,
          source: unicodeSuppressionCommands + (data.source || '')
        };
      }
      return $http.value
        .post(
          API_URL.value + '/project/' + project.value + '/preview',
          setReplaceUnicodeErrorWithText ? data : {}
        )
        .then(() => {
          if (logs.value.preview && logs.value.preview.log) {
            if (/ERR(?::|>).*Unicode character/i.test(logs.value.preview.log)) {
              console.log('Unicode character error detected in preview log');
              if (!setReplaceUnicodeErrorWithText) {
                this.preview(data, true); // Retry with suppression
              }
            }
          }
        });
    },
    print(data: ExamData) {
      return $http.value
        .post(API_URL.value + '/project/' + project.value + '/print', data)
        .catch((msg) => {
          console.error(msg);
          Notify.create({
            type: 'negative',
            message: msg,
            position: 'top-right'
          });
        });
    },
    copyProject(src: string, dest: string) {
      return $http.value
        .post(API_URL.value + '/project/' + src + '/copy/project', {
          project: dest
        })
        .catch((msg) => {
          console.error(msg);
          Notify.create({
            type: 'negative',
            message: msg,
            position: 'top-right'
          });
        });
    },
    copyContent(src: string, request: CopyRequest) {
      return $http.value.post(API_URL.value + '/project/' + src + '/copy/content', request);
    },
    copyGraphics(src: string, dest: string) {
      return $http.value
        .post(API_URL.value + '/project/' + src + '/copy/graphics', {
          project: dest
        })
        .catch((msg) => {
          console.error(msg);
          Notify.create({
            type: 'negative',
            message: msg,
            position: 'top-right'
          });
        });
    },
    copyCodes(src: string, dest: string) {
      return $http.value
        .post(API_URL.value + '/project/' + src + '/copy/codes', {
          project: dest
        })
        .catch((msg) => {
          console.error(msg);
          Notify.create({
            type: 'negative',
            message: msg,
            position: 'top-right'
          });
        });
    },
    deleteProject() {
      return $http.value.post(API_URL.value + '/project/' + project.value + '/delete');
    },
    renameProject(name: string) {
      return $http.value
        .post(API_URL.value + '/project/' + project.value + '/rename', {
          name: name
        })
        .then((res: any) => {
          return res.data;
        });
    },
    addUser(username: string, project: string) {
      return $http.value.post(API_URL.value + '/project/' + project + '/add', {
        username: username
      });
    },
    removeUser(username: string, project: string) {
      return $http.value.post(API_URL.value + '/project/' + project + '/remove', {
        username: username
      });
    },
    setZoneManual(project: string, zone: PageZone) {
      return $http.value.post(API_URL.value + '/project/' + project + '/capture/setmanual', zone);
    },
    setPageAuto(project: string, page: Page) {
      return $http.value.post(API_URL.value + '/project/' + project + '/capture/setauto', page);
    },
    loadHistory() {
      return $http.value.get(API_URL.value + '/project/' + project.value + '/gitlogs');
    },
    revertGit(sha: string) {
      return $http.value
        .post(API_URL.value + '/project/' + project.value + '/revert', {
          sha: sha
        })
        .then(() => {
          router.push({ name: 'Edit', params: { project: project.value } });
        });
    },
    changePassword(password: string, newPassword: string) {
      return $http.value.post(API_URL.value + '/changePassword', {
        username: store.user?.username,
        password: password,
        newPassword: newPassword
      });
    },
    // options URL
    downloadURL() {
      return `${API_URL.value}/project/${project.value}/zip?token=${store.token}`;
    },
    downloadODSURL() {
      return `${API_URL.value}/project/${project.value}/ods?token=${store.token}`;
    },
    downloadCSVURL() {
      return `${API_URL.value}/project/${project.value}/static/students.csv?token=${store.token}`;
    },
    scoringURL() {
      return `${API_URL.value}/project/${project.value}/scoring?token=${store.token}`;
    },
    markURL() {
      return `${API_URL.value}/project/${project.value}/mark?token=${store.token}`;
    },
    resetLockURL() {
      return `${API_URL.value}/project/${project.value}/reset/lock?token=${store.token}`;
    },
    dbVersionsURL() {
      return `${API_URL.value}/project/${project.value}/dbversions?token=${store.token}`;
    },
    getDataJson() {
      return $http.value
        .get(`${API_URL.value}/project/${project.value}/static/data.json?token=${store.token}`)
        .then((r) => {
          return r.data;
        })
        .catch(() => {
          return;
        });
    },
    getCsvFields() {
      return $http.value.get(`${API_URL.value}/project/${project.value}/csv`).then((r) => {
        const result = Papa.parse(r.data as string, {
          header: true,
          dynamicTyping: true,
          skipEmptyLines: true
        });
        const fields = result.meta.fields;
        fields?.sort();
        return fields;
      });
    }
  };
});
