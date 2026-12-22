import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { Quasar } from 'quasar';
import ProjectArchiveControl from '@/components/Options/ProjectArchiveControl.vue';

const state = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  loadOptions: vi.fn(),
  approve: undefined as (() => Promise<void>) | undefined
}));
vi.mock('@/stores/api', () => ({
  useApiStore: () => ({
    project: 'exam',
    URL: '/api',
    options: { status: { locked: '0' } },
    loadOptions: state.loadOptions,
    $http: { get: state.get, post: state.post }
  })
}));
vi.mock('quasar', async (original) => ({
  ...(await original<typeof import('quasar')>()),
  useQuasar: () => ({
    dialog: () => ({
      onOk: (approve: () => Promise<void>) => {
        state.approve = approve;
      }
    })
  })
}));
let wrapper: VueWrapper | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  state.get.mockReset().mockResolvedValue({ data: { cleanupPending: false, job: null } });
  state.post.mockReset().mockResolvedValue({ data: { id: 'job' } });
  state.loadOptions.mockReset().mockResolvedValue(undefined);
  state.approve = undefined;
});
afterEach(() => {
  wrapper?.unmount();
  vi.useRealTimers();
});

it('requires confirmation and uses the project-member endpoint, with scoped progress', async () => {
  wrapper = mount(ProjectArchiveControl, { global: { plugins: [Quasar] } });
  await flushPromises();
  await wrapper.find('button').trigger('click');
  expect(state.post).not.toHaveBeenCalled();
  state.get.mockResolvedValue({
    data: { cleanupPending: false, job: { state: 'queued', progress: 'Waiting for operations' } }
  });
  await state.approve!();
  await flushPromises();
  expect(state.post).toHaveBeenCalledWith('/api/project/exam/archive', {});
  expect(wrapper.text()).toContain('Waiting for operations');
  expect(state.get.mock.calls.every(([url]) => url === '/api/project/exam/archive/status')).toBe(
    true
  );
  wrapper.unmount();
  const requests = state.get.mock.calls.length;
  await vi.advanceTimersByTimeAsync(3000);
  expect(state.get).toHaveBeenCalledTimes(requests);
});

it('shows validation errors and leaves the archive action available for correction and retry', async () => {
  state.post.mockRejectedValue({ response: { data: { error: 'Annotate all papers first' } } });
  wrapper = mount(ProjectArchiveControl, { global: { plugins: [Quasar] } });
  await flushPromises();
  await wrapper.find('button').trigger('click');
  await state.approve!();
  await flushPromises();
  expect(wrapper.text()).toContain('Annotate all papers first');
  expect(wrapper.find('button').attributes('disabled')).toBeUndefined();
});
