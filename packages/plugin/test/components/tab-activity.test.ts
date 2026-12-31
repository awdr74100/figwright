// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';

import TabActivity from '../../ui/components/TabActivity.vue';
import type { ActivityEntry } from '../../ui/relay/state.js';

const completed: ActivityEntry[] = Array.from({ length: 100 }, (_, i) => ({
  id: String(i),
  method: 'get_node',
  startedAt: Date.now(),
  status: 'ok',
}));
const active: ActivityEntry = {
  id: 'slow',
  writeId: 'w',
  method: 'batch',
  startedAt: Date.now(),
  status: 'waiting',
};

describe('activity navigation', () => {
  it('keeps a slow write visible above 100 later reads and offers all retained records', async () => {
    const wrapper = mount(TabActivity, {
      props: { connected: true, activity: [...completed, active] },
    });
    expect(wrapper.findAll('li')).toHaveLength(51);
    expect(wrapper.find('li').text()).toContain('Awaiting result');
    await wrapper.find('select').setValue('all');
    expect(wrapper.findAll('li')).toHaveLength(101);
    await wrapper.find('select').setValue('100');
    expect(wrapper.findAll('li')).toHaveLength(101);
    wrapper.unmount();
  });

  it('filters unresolved and failed calls with an accessible selection state', async () => {
    const wrapper = mount(TabActivity, {
      props: {
        connected: true,
        activity: [...completed, active, { ...active, id: 'bad', status: 'error' }],
      },
    });
    const filters = wrapper.find('[aria-label="Filter activity"]').findAll('button');
    await filters[1]!.trigger('click');
    expect(filters[1]!.attributes('aria-pressed')).toBe('true');
    expect(wrapper.findAll('li')).toHaveLength(1);
    await filters[2]!.trigger('click');
    expect(wrapper.findAll('li')).toHaveLength(2);
    wrapper.unmount();
  });
});
