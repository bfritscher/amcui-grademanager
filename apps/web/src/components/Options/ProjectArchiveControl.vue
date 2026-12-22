<template>
  <section class="q-my-lg">
    <h2 class="text-h5">Archive project</h2>
    <p>
      Keep questions, saved grades and annotated PDFs available here in read-only mode. Permanently
      remove original scans, stored scan images, previews and Git history.
    </p>
    <q-banner v-if="error" class="bg-red-1 text-negative q-mb-sm">{{ error }}</q-banner>
    <q-banner v-if="status?.job" class="bg-grey-2 q-mb-sm" role="status">
      {{ status.job.progress }}<span v-if="status.job.error"> — {{ status.job.error }}</span>
    </q-banner>
    <q-btn
      v-if="!API.options.status.archived || status?.cleanupPending"
      color="warning"
      :disable="
        busy ||
        API.options.status.archiving === '1' ||
        ['queued', 'running'].includes(status?.job?.state || '')
      "
      :label="status?.cleanupPending ? 'Retry archive cleanup' : 'Archive project permanently'"
      @click="archive"
    />
  </section>
</template>
<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import { useQuasar } from 'quasar';
import { useApiStore } from '@/stores/api';
const API = useApiStore();
const $q = useQuasar();
const busy = ref(false);
const error = ref('');
const status = ref<{
  cleanupPending: boolean;
  job: { state: string; progress: string; error?: string } | null;
}>();
let timer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
const project = API.project;
const base = `${API.URL}/project/${encodeURIComponent(project)}/archive`;
async function refresh() {
  try {
    const response = await API.$http.get(base + '/status');
    if (disposed || API.project !== project) return;
    status.value = response.data;
    await API.loadOptions();
  } catch (e: any) {
    error.value = e.response?.data?.error || e.message;
  } finally {
    if (
      !disposed &&
      API.project === project &&
      (busy.value || ['queued', 'running'].includes(status.value?.job?.state || ''))
    )
      timer = setTimeout(() => {
        void refresh();
      }, 2000);
  }
}
function archive() {
  $q.dialog({
    title: 'Archive this project permanently?',
    message:
      'All papers must have current annotations. Editing and generation will stop. All files in scans/, including files not referenced by AMC, and Git history will be deleted; continuing work requires a new project copy.',
    cancel: true,
    persistent: true
  }).onOk(async () => {
    busy.value = true;
    error.value = '';
    try {
      await API.$http.post(base, {});
    } catch (e: any) {
      error.value = e.response?.data?.error || e.message;
    } finally {
      busy.value = false;
      await refresh();
    }
  });
}
onMounted(() => {
  void refresh();
});
onUnmounted(() => {
  disposed = true;
  clearTimeout(timer);
});
</script>
