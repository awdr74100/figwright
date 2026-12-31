// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ActivityEntry } from '../../ui/relay/state.js';

// The row's job is to hand the right ids to the canvas; posting them to the sandbox is that
// module's concern, so it's stubbed at the boundary.
const reveal = vi.hoisted(() => vi.fn<(ids: readonly string[]) => void>());
vi.mock('../../ui/sandbox/commands.js', () => ({ revealOnCanvas: reveal }));

const { default: TabActivityRow } = await import('../../ui/components/TabActivityRow.vue');

const payload = (over: Partial<ActivityEntry['payload']> = {}) => ({
  preview: '{"node":"ok"}',
  bytes: 2048,
  truncated: false,
  ...over,
});

const entry = (over: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id: 'req-1',
  method: 'get_design_context',
  startedAt: Date.now(),
  status: 'ok',
  ...over,
});

const mountRow = (over: Partial<ActivityEntry> = {}) =>
  mount(TabActivityRow, { props: { entry: entry(over) } });

/** The expand container is the grid whose rows animate between 0fr and 1fr. */
const isExpanded = (wrapper: ReturnType<typeof mountRow>): boolean =>
  wrapper.find('.grid-rows-\\[1fr\\]').exists();

/** The reveal control is the only button carrying the crosshair glyph. */
const revealButton = (wrapper: ReturnType<typeof mountRow>) =>
  wrapper.find('button:has(.lucide-crosshair)');

describe('TabActivityRow', () => {
  beforeEach(() => {
    reveal.mockClear();
  });

  it('shows the method name', () => {
    expect(mountRow().text()).toContain('get_design_context');
  });

  describe('status', () => {
    it('renders a tick for a successful call', () => {
      const wrapper = mountRow({ status: 'ok' });
      expect(wrapper.html()).toContain('text-success');
      expect(wrapper.find('.lucide-check').exists()).toBe(true);
    });

    it('renders a cross and reddens the method for a failed call', () => {
      const wrapper = mountRow({ status: 'error', error: 'boom' });
      expect(wrapper.html()).toContain('text-danger');
      expect(wrapper.find('.lucide-x').exists()).toBe(true);
    });

    // The reason a call failed used to exist only in the diagnostic bundle: the row rendered a red
    // X, and expanding it showed the request and nothing else — so an editor-caused failure (FigJam
    // has no styles, Dev Mode is read-only) read as an unexplained red line to the person watching
    // the panel. Found live in FigJam.
    it('shows why a call failed when the row is expanded', async () => {
      const message = 'not a function (editor: figjam — FigJam has no components…)';
      const wrapper = mountRow({ status: 'error', error: message });

      await wrapper.find('button').trigger('click');

      expect(wrapper.text()).toContain('Error');
      expect(wrapper.text()).toContain(message);
    });

    // The base entry carries neither request nor payload, so this is a failure whose only content
    // is the error — it still has to open, or the reason stays unreachable.
    it('opens a failed call that carries nothing but the error', () => {
      const wrapper = mountRow({ status: 'error', error: 'boom' });

      expect(wrapper.find('button').exists()).toBe(true);
    });

    // A pending call has no glyph yet — just a dot that breathes so it reads as in-flight.
    it('shows no status glyph while pending, and breathes', () => {
      const wrapper = mountRow({ status: 'pending' });
      expect(wrapper.find('.lucide-check').exists()).toBe(false);
      expect(wrapper.find('.lucide-x').exists()).toBe(false);
      expect(wrapper.html()).toContain('animate-breathe');
    });
  });

  describe('duration', () => {
    it('shows elapsed seconds while the call is running', () => {
      expect(mountRow({ status: 'pending', startedAt: Date.now() - 5000 }).text()).toContain('5s');
    });

    it('mutes a fast call', () => {
      const wrapper = mountRow({ durationMs: 120 });
      expect(wrapper.text()).toContain('120ms');
      expect(wrapper.html()).toContain('text-faint');
    });

    it('warns on a call slow enough to notice', () => {
      const wrapper = mountRow({ durationMs: 2001 });
      expect(wrapper.html()).toContain('text-warning');
    });

    it('treats the threshold itself as fast', () => {
      const wrapper = mountRow({ durationMs: 2000 });
      expect(wrapper.find('span.text-warning').exists()).toBe(false);
    });
  });

  // The list shows relative ages because that reads best for what just happened; the wall clock is
  // for reconciling a specific call against a log or a recording.
  describe('wall-clock time', () => {
    const startedAt = new Date(2026, 6, 25, 14, 22, 1).getTime();

    it('spells out the start time in the expanded detail', () => {
      const wrapper = mountRow({ startedAt, payload: payload() });

      expect(wrapper.text()).toContain('Started 14:22:01');
    });

    it('also carries it as a hover title on the age', () => {
      const titles = mountRow({ startedAt })
        .findAll('[title]')
        .map(element => element.attributes('title'));

      expect(titles).toContain('14:22:01');
    });
  });

  describe('expansion', () => {
    it('is not interactive when there is nothing to show', () => {
      const wrapper = mountRow();

      expect(wrapper.find('button').exists()).toBe(false);
      // No chevron either — the column stays as an empty spacer so rows keep aligning.
      expect(wrapper.find('.lucide-chevron-right').exists()).toBe(false);
    });

    it('renders a button and chevron when a payload exists', () => {
      const wrapper = mountRow({ payload: payload() });
      expect(wrapper.find('button').exists()).toBe(true);
      expect(wrapper.find('.lucide-chevron-right').exists()).toBe(true);
    });

    /**
     * The request snapshot is recorded at dispatch, so it is readable while the call is still
     * running — which is when it matters most, since a call that is taking too long is the one
     * whose arguments you want to see.
     */
    describe('while the call is still in flight', () => {
      const inFlight = {
        status: 'pending' as const,
        request: payload({ preview: '{"nodeId":"1:2"}' }),
      };

      it('opens on a pending call that has recorded its params', async () => {
        const wrapper = mountRow(inFlight);
        expect(wrapper.find('button').exists()).toBe(true);

        await wrapper.find('button').trigger('click');

        expect(isExpanded(wrapper)).toBe(true);
        expect(wrapper.text()).toContain('Request');
        expect(wrapper.text()).toContain('nodeId');
      });

      // Absence is the signal: the breathing dot and empty duration already say "running", and a
      // placeholder would only add a second layout shift when the real block lands.
      it('shows no result block until there is a result', async () => {
        const wrapper = mountRow(inFlight);

        await wrapper.find('button').trigger('click');

        expect(wrapper.text()).not.toContain('Payload → LLM');
      });

      it('slides the result in under a row the user already opened', async () => {
        const wrapper = mountRow(inFlight);
        await wrapper.find('button').trigger('click');
        expect(isExpanded(wrapper)).toBe(true);

        await wrapper.setProps({
          entry: entry({ ...inFlight, status: 'ok', durationMs: 42, payload: payload() }),
        });

        // Still open — settling a call must not collapse what the user was reading.
        expect(isExpanded(wrapper)).toBe(true);
        expect(wrapper.text()).toContain('Payload → LLM');
        expect(wrapper.text()).toContain('Request');
      });
    });

    it('starts collapsed and toggles open and shut on click', async () => {
      const wrapper = mountRow({ payload: payload() });
      expect(isExpanded(wrapper)).toBe(false);

      await wrapper.find('button').trigger('click');
      expect(isExpanded(wrapper)).toBe(true);

      await wrapper.find('button').trigger('click');
      expect(isExpanded(wrapper)).toBe(false);
    });

    it('rotates the chevron while open', async () => {
      const wrapper = mountRow({ payload: payload() });
      expect(wrapper.html()).not.toContain('rotate-90');

      await wrapper.find('button').trigger('click');

      expect(wrapper.html()).toContain('rotate-90');
    });

    it('shows the payload block, with its size', () => {
      const wrapper = mountRow({ payload: payload({ bytes: 2048 }) });

      expect(wrapper.text()).toContain('Payload → LLM');
      expect(wrapper.text()).toContain('2.0 KB');
    });

    it('shows a request block only when the call recorded params', () => {
      expect(mountRow({ payload: payload() }).text()).not.toContain('Request');

      const withRequest = mountRow({
        payload: payload(),
        request: { preview: '{"nodeId":"1:2"}', bytes: 16, truncated: false },
      });

      expect(withRequest.text()).toContain('Request');
      expect(withRequest.text()).toContain('nodeId');
    });

    it('warns when the preview was cut short', () => {
      const wrapper = mountRow({ payload: payload({ truncated: true }) });
      expect(wrapper.text()).toContain('the full result was larger');
    });
  });

  describe('reveal on canvas', () => {
    it('offers a reveal control when the call named a node', () => {
      expect(revealButton(mountRow({ nodeIds: ['1:1'] })).exists()).toBe(true);
    });

    // The control is icon-only, so it needs a name of its own to be announced at all.
    it('names the reveal control after the call it belongs to', () => {
      const label = revealButton(mountRow({ nodeIds: ['1:1'] })).attributes('aria-label');

      expect(label).toBe('Reveal the nodes get_design_context touched');
    });

    // A read-only query that touched no node has nothing to jump to.
    it('offers nothing when the call named no node', () => {
      expect(revealButton(mountRow()).exists()).toBe(false);
      expect(revealButton(mountRow({ nodeIds: [] })).exists()).toBe(false);
    });

    it('hands every id from the entry to the canvas', async () => {
      const wrapper = mountRow({ nodeIds: ['1:1', '2:2'] });

      await revealButton(wrapper).trigger('click');

      expect(reveal).toHaveBeenCalledWith(['1:1', '2:2']);
    });

    // The row underneath is a toggle; revealing must not also expand it.
    it('does not expand the row', async () => {
      const wrapper = mountRow({ nodeIds: ['1:1'], payload: payload() });

      await revealButton(wrapper).trigger('click');

      expect(isExpanded(wrapper)).toBe(false);
    });

    it('is available on a failed call too', async () => {
      const wrapper = mountRow({ status: 'error', error: 'boom', nodeIds: ['1:1'] });

      await revealButton(wrapper).trigger('click');

      expect(reveal).toHaveBeenCalledWith(['1:1']);
    });
  });
});

describe('write recovery presentation', () => {
  it('shows a timeout as unresolved, not a failed write', () => {
    const wrapper = mountRow({
      status: 'waiting',
      writeId: 'stable-id',
      error: 'timeout',
      durationMs: 1000,
    });
    expect(wrapper.text()).toContain('Awaiting result');
    expect(wrapper.text()).toContain('Copy write ID');
    expect(wrapper.find('.lucide-x').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Error');
    wrapper.unmount();
  });

  it('does not claim a recovered result was delivered to the model', () => {
    const wrapper = mountRow({ status: 'ok', recovered: true, payload: payload() });
    expect(wrapper.text()).toContain('Late result');
    expect(wrapper.text()).toContain('Recovered result');
    expect(wrapper.text()).not.toContain('Payload → LLM');
    wrapper.unmount();
  });
});
