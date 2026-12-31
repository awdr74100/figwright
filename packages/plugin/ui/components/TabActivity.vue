<script setup lang="ts">
import { Radio } from '@lucide/vue';
import { computed, ref } from 'vue';

import { isActiveCall, type ActivityEntry } from '../relay/state.js';
import TabActivityRow from './TabActivityRow.vue';

const props = defineProps<{
  activity: readonly ActivityEntry[];
  /** Drives the empty-state copy: waiting to connect reads differently from connected-but-idle. */
  connected: boolean;
}>();

const filter = ref<'all' | 'running' | 'attention'>('all');
const limit = ref('50');
const running = computed(() => props.activity.filter(isActiveCall));
const attention = computed(() =>
  props.activity.filter(entry => entry.status === 'waiting' || entry.status === 'error'),
);
const matching = computed(() =>
  filter.value === 'running'
    ? running.value
    : filter.value === 'attention'
      ? attention.value
      : props.activity,
);
const visible = computed(() => {
  const active = matching.value.filter(isActiveCall);
  const completed = matching.value.filter(entry => !isActiveCall(entry));
  return [
    ...active,
    ...(limit.value === 'all' ? completed : completed.slice(0, Number(limit.value))),
  ];
});
</script>

<template>
  <div v-if="activity.length > 0" class="mb-2 space-y-2 border-b border-line pb-2">
    <div class="flex items-center gap-1" role="group" aria-label="Filter activity">
      <button
        v-for="choice in [
          ['all', 'All', activity.length],
          ['running', 'Running', running.length],
          ['attention', 'Needs attention', attention.length],
        ] as const"
        :key="choice[0]"
        class="rounded-md px-2 py-1 text-meta transition-colors hover:bg-hover"
        :class="filter === choice[0] ? 'bg-raised text-fg' : 'text-dim'"
        :aria-pressed="filter === choice[0]"
        @click="filter = choice[0]"
      >
        {{ choice[1] }} <span class="ml-1 text-faint tabular-nums">{{ choice[2] }}</span>
      </button>
    </div>
    <div class="flex items-center justify-between gap-2 text-meta text-faint">
      <span>Running first · Last 100 completed</span>
      <label class="flex items-center gap-1"
        >Show
        <select
          v-model="limit"
          aria-label="Completed activity shown"
          class="rounded border border-line bg-raised px-1 py-0.5 text-dim"
        >
          <option value="50">50</option>
          <option value="100">100</option>
          <option value="all">All</option>
        </select>
      </label>
    </div>
  </div>
  <TransitionGroup v-if="visible.length > 0" tag="ul" name="row" class="flex flex-col gap-px">
    <TabActivityRow v-for="entry in visible" :key="entry.id" :entry="entry" />
  </TransitionGroup>

  <!-- `flex-1`, not `h-full`: the scrolled panel this sits in is `min-h-full` so that a long list
       can grow past the viewport, and a percentage height resolves against nothing under a parent
       whose height is only a minimum. Filling the flex line centers this against the same box. -->
  <p v-else-if="activity.length > 0" class="px-2 py-6 text-center text-dim">
    {{ filter === 'running' ? 'No calls are running.' : 'No calls need attention.' }}
  </p>
  <div v-else class="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 text-center">
    <Radio class="mb-0.5 size-6 text-faint" />
    <p class="font-medium text-dim">
      {{ connected ? 'Connected and idle' : 'Waiting for the MCP client' }}
    </p>
    <p class="text-meta leading-relaxed text-dim">
      {{
        connected
          ? 'Tool calls from your agent will show up here.'
          : 'Start your agent — this panel connects automatically.'
      }}
    </p>
  </div>
</template>
