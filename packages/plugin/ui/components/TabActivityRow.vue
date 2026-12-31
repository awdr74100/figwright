<script setup lang="ts">
import { Check, ChevronRight, Crosshair, X } from '@lucide/vue';
import { computed, ref } from 'vue';

import { useSharedNow } from '../composables/useSharedNow.js';
import { formatClockTime, formatRelativeTime } from '../lib/format.js';
import { isActiveCall, type ActivityEntry, type ActivityStatus } from '../relay/state.js';
import { revealOnCanvas } from '../sandbox/commands.js';
import UiCopyButton from './UiCopyButton.vue';
import UiPayloadBlock from './UiPayloadBlock.vue';
import UiSectionHeading from './UiSectionHeading.vue';

const props = defineProps<{ entry: ActivityEntry }>();

const STATUS_COLOR = {
  pending: 'text-warning',
  waiting: 'text-warning',
  ok: 'text-success',
  error: 'text-danger',
} satisfies Record<ActivityStatus, string>;

/** A call slow enough to be worth noticing gets warm-toned rather than muted. */
const SLOW_CALL_MS = 2000;

const now = useSharedNow();

// Expansion is per-row state: the list keys rows by request id, so Vue reuses this component across
// updates and the open/closed state survives new calls arriving above it.
const expanded = ref(false);
/**
 * Openable as soon as there is anything to show — which is at dispatch, since the request snapshot
 * is recorded before the call is sent. Waiting for the result would withhold the arguments exactly
 * when they matter most: while a call is still running and you want to know what it was asked to
 * do.
 */
const expandable = computed(
  () =>
    props.entry.writeId !== undefined ||
    props.entry.request !== undefined ||
    props.entry.payload !== undefined ||
    props.entry.error !== undefined,
);

// Calls that named a node can jump the canvas to it; read-only queries usually can't.
const revealable = computed(() => (props.entry.nodeIds?.length ?? 0) > 0);
const reveal = (): void => revealOnCanvas(props.entry.nodeIds ?? []);

const active = computed(() => isActiveCall(props.entry));
const duration = computed(() =>
  active.value ? Math.max(0, now.value.getTime() - props.entry.startedAt) : props.entry.durationMs,
);

const durationTone = computed(() =>
  duration.value !== undefined && duration.value > SLOW_CALL_MS ? 'text-warning' : 'text-faint',
);
</script>

<template>
  <li>
    <!-- The row is a container, not a control: the expand toggle and the reveal button have to be
         siblings, since a button can't legally nest inside another one. That split leaves gaps
         belonging to no child — the `gap-2` between the two icons, this element's own padding — and
         the whole row lights up on hover, so those gaps read as clickable and aren't. Toggling here
         too closes them: clicks that reached a child have already been handled, and Reveal stops
         its own from bubbling, so this only ever fires for the space between them. The keyboard
         path is unaffected — this is a div, and the real button inside still carries the semantics
         and the tab stop. -->
    <div
      class="group flex w-full items-center gap-2 rounded-md px-1.5 py-1 transition-colors duration-150"
      :class="expandable ? 'hover:bg-hover' : ''"
      @click="expandable && (expanded = !expanded)"
    >
      <!-- Still a real button when there is something to open: it carries the semantics, the tab
           stop, and the focus ring, and its activation — pointer or keyboard — bubbles to the
           handler on the row. -->
      <component
        :is="expandable ? 'button' : 'div'"
        class="flex min-w-0 flex-1 items-center gap-2 text-left"
        :aria-expanded="expandable ? expanded : undefined"
      >
        <span
          class="grid size-3 shrink-0 place-items-center"
          :class="[STATUS_COLOR[entry.status], active ? 'animate-breathe' : '']"
        >
          <Check v-if="entry.status === 'ok'" class="size-3" />
          <X v-else-if="entry.status === 'error'" class="size-3" />
          <span v-else class="size-1.5 rounded-full bg-current" />
        </span>

        <span class="flex min-w-0 flex-1 flex-col">
          <span
            class="truncate font-medium"
            :class="entry.status === 'error' ? 'text-danger' : 'text-fg'"
            :title="entry.method"
            >{{ entry.method }}</span
          >
          <span v-if="entry.status === 'waiting'" class="text-meta text-warning"
            >Awaiting result</span
          >
          <span v-else-if="entry.recovered" class="text-meta text-dim">Late result</span>
        </span>

        <span class="shrink-0 text-meta tabular-nums" :class="durationTone">
          {{
            duration === undefined
              ? ''
              : active || duration >= 10_000
                ? `${(duration / 1000).toFixed(0)}s`
                : `${duration}ms`
          }}
        </span>
        <!-- Relative age reads best at a glance; the exact clock time is there on hover for when
             you're lining the panel up against a log or a recording. -->
        <span
          class="w-7 shrink-0 text-right text-meta text-faint tabular-nums"
          :title="formatClockTime(entry.startedAt)"
        >
          {{ formatRelativeTime(entry.startedAt, now.getTime()) }}
        </span>
      </component>

      <!-- Reveal stays out of the way until the row is hovered — it's a secondary action, and the
           list is long. The slot is always present so the columns keep aligning, and when this call
           named no nodes it is left empty — clicks there reach the row's handler like any other
           gap, so it opens the row instead of being a dead cell the eye can't predict. Reveal is
           the one thing here that is NOT the row's toggle, so it stops its click from reaching it —
           otherwise jumping the canvas would expand the row on the way out. -->
      <span class="grid size-3 shrink-0 place-items-center">
        <button
          v-if="revealable"
          class="text-faint opacity-0 transition-opacity duration-150 group-hover:opacity-100 hover:text-fg focus-visible:opacity-100"
          :aria-label="`Reveal the nodes ${entry.method} touched`"
          title="Select and zoom to the nodes this call touched"
          @click.stop="reveal"
        >
          <Crosshair class="size-3" />
        </button>
      </span>

      <!-- Purely the open/closed indicator, and deliberately not a control of its own: it needs no
           handler now that the row itself toggles, and no hover treatment either — the Crosshair
           beside it is the only distinct action here, and its hover is what says so. Give both a
           hover and the row reads as two buttons sitting side by side. -->
      <span class="grid size-3 shrink-0 place-items-center text-faint">
        <ChevronRight
          v-if="expandable"
          class="size-3 transition-transform duration-200 ease-standard"
          :class="expanded ? 'rotate-90' : ''"
        />
      </span>
    </div>

    <!-- 0fr → 1fr animates to the content's natural height without measuring it in JS — which is
         also what lets the result block slide in later, under an already-open row. -->
    <div
      v-if="expandable"
      class="grid transition-[grid-template-rows] duration-240 ease-out-expo"
      :class="expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'"
    >
      <div class="overflow-hidden">
        <div class="mt-1 mb-2 ml-3.5 space-y-2.5 border-l border-line pl-2.5">
          <!-- The row shows a relative age because that reads best at a glance; the wall clock
               belongs here, where you've opened a specific call to reconcile it against a log or a
               recording. -->
          <p class="font-mono text-meta text-faint">
            Started {{ formatClockTime(entry.startedAt) }}
          </p>

          <!-- Why it failed, first — before the arguments, which are context for the reason rather
               than the other way round. The row's red X says something went wrong and the request
               says what was asked; without this the two never meet, and a failure caused by the
               editor (FigJam has no styles, Dev Mode is read-only) reads as an unexplained red
               line. The message can be long, so it wraps and scrolls rather than stretching the
               panel. -->
          <div v-if="entry.writeId" class="flex items-center justify-between gap-2">
            <span class="truncate font-mono text-meta text-faint" :title="entry.writeId"
              >Write {{ entry.writeId }}</span
            >
            <UiCopyButton label="Copy write ID" :value="entry.writeId" compact />
          </div>
          <p v-if="entry.status === 'waiting'" class="text-meta leading-relaxed text-warning">
            The agent stopped waiting. The edit may still finish; avoid repeating it. Its result
            will appear here automatically.
          </p>
          <p v-else-if="entry.recovered" class="text-meta leading-relaxed text-dim">
            This result arrived after the agent stopped waiting. The completed outcome is shown
            below.
          </p>
          <div v-if="entry.error && entry.status !== 'waiting'">
            <UiSectionHeading class="mb-1">Error</UiSectionHeading>
            <p
              class="max-h-40 overflow-auto rounded-md bg-raised p-2 font-mono text-meta leading-snug wrap-break-word text-danger"
            >
              {{ entry.error }}
            </p>
          </div>

          <UiPayloadBlock
            v-if="entry.request"
            label="Request"
            :preview="entry.request.preview"
            max-height="max-h-40"
          />
          <!-- Absent while the call is in flight. Its absence is the signal — the row's breathing
               dot and empty duration already say "running", so a placeholder here would only add a
               second layout shift when the real block arrives. -->
          <UiPayloadBlock
            v-if="entry.payload"
            :label="entry.recovered ? 'Recovered result' : 'Payload → LLM'"
            :preview="entry.payload.preview"
            :bytes="entry.payload.bytes"
            :truncated="entry.payload.truncated"
          />
        </div>
      </div>
    </div>
  </li>
</template>
