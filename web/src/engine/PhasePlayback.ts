import { sampleTransition } from './HumanRig';
import type { PnfPhaseId, PoseId, Stretch3DSpec } from './types';

type Path = { from: PoseId; to: PoseId; t: number };
type Part = '就位' | '进入' | '保持' | '发力' | '维持' | '卸力' | '放松' | '完成';
interface Segment {
  path: Path;
  end: number;
  seconds: number;
  part: Part;
}

const order: PnfPhaseId[] = ['setup', 'stretch', 'resist', 'deepen'];
const stationary = (id: PoseId): Path => ({ from: id, to: id, t: 1 });
const leg = (from: PoseId, to: PoseId, seconds: number, part: Part): Segment =>
  ({ path: { from, to, t: 0 }, end: 1, seconds, part });
const hold = (id: PoseId, seconds: number, part: Part): Segment =>
  ({ path: stationary(id), end: 1, seconds, part });

/** All travel, including interrupted/reversed selections, stays on authored IK paths. */
function route(current: Path, goal: PoseId, spec: Stretch3DSpec): Segment[] {
  const travelTime = (from: PoseId, to: PoseId) =>
    spec.returnBend && (from === 'stretch' || from === 'deepen') && to === 'setup' ? 3 : 1.25;
  const edges: [PoseId, PoseId][] = [
    ['setup', 'stretch'], ['stretch', 'resist'], ['resist', 'deepen'], ['deepen', 'setup'], ['setup', 'mistake'],
  ];
  if (spec.technique.resistance === 'move' && spec.phases[2].relaxSec) edges.push(['stretch', 'deepen']);
  const options = [0, 1].map(end => {
    const start = end ? current.to : current.from;
    const distance = current.from === current.to ? 0 : Math.abs(end - current.t);
    const first: Segment[] = distance > 0
      ? [{ path: current, end, seconds: distance * travelTime(current.from, current.to), part: '就位' }] : [];
    const queue = [{ node: start, steps: first }];
    const visited = new Set<PoseId>([start]);
    for (const { node, steps } of queue) {
      if (node === goal) return steps;
      for (const [a, b] of edges) {
        const next = node === a ? b : node === b ? a : undefined;
        if (!next || visited.has(next)) continue;
        visited.add(next);
        // A wall slide has a separate folded-leg return, even on a manual reset.
        const returning = spec.returnBend && node === 'stretch' && next === 'setup';
        const forward = node === a || returning;
        const path = returning ? { from: node, to: next, t: 0 } : { from: a, to: b, t: forward ? 0 : 1 };
        queue.push({ node: next, steps: [...steps, {
          path, end: forward ? 1 : 0,
          seconds: spec.technique.resistance === 'hold' && a === 'stretch' && b === 'resist' ? 0 : travelTime(path.from, path.to),
          part: '就位',
        }] });
      }
    }
    throw Error('Disconnected exercise poses');
  });
  const duration = (segments: Segment[]) => segments.reduce((sum, segment) => sum + segment.seconds, 0);
  return (duration(options[0]) <= duration(options[1]) ? options[0] : options[1]).filter(s => s.seconds > 0);
}

export class PhasePlayback {
  phase: PnfPhaseId;
  playing = false;
  single = false;
  time = 0;
  private segments: Segment[] = [];
  private index = 0;
  private elapsed = 0;
  private completed = false;
  private still: Path;

  constructor(readonly spec: Stretch3DSpec, phase: PnfPhaseId, playing: boolean) {
    this.phase = phase;
    this.still = stationary(phase);
    if (playing) this.select(phase, false);
  }

  private get segment() { return this.segments[this.index]; }

  get cursor(): Path {
    const s = this.segment;
    if (!s) return this.still;
    if (s.path.from === s.path.to) return s.path;
    return { ...s.path, t: s.path.t + (s.end - s.path.t) * this.elapsed / s.seconds };
  }

  sample(path = this.cursor) {
    if (path.from === path.to) return this.spec.poses[path.to];
    return sampleTransition(this.spec, path.from, path.to, path.t);
  }

  private get isometric() {
    return this.segment?.part === '发力' && this.spec.technique.resistance === 'hold';
  }

  get part(): Part {
    if (this.completed) return '完成';
    if (!this.segment) return this.phase === 'resist' ? '发力' : '保持';
    if (!this.isometric) return this.segment.part;
    const progress = this.elapsed / this.segment.seconds;
    if (progress < .32) return '发力';
    return progress < .75 ? '维持' : '卸力';
  }

  get remaining() {
    if (!this.segment) return this.completed ? 0 : this.spec.phases[order.indexOf(this.phase)].durationSec;
    if (this.isometric) {
      const end = this.part === '发力' ? .32 : this.part === '维持' ? .75 : 1;
      return this.segment.seconds * end - this.elapsed;
    }
    return this.segment.seconds - this.elapsed;
  }

  get progress() {
    if (!this.segment) return this.completed ? 1 : 0;
    const sum = (begin: number) => this.segments.slice(begin).reduce((n, s) => n + s.seconds, 0);
    return 1 - (sum(this.index) - this.elapsed) / sum(0);
  }
  get effort() {
    if (!this.segment) return !this.completed && this.phase === 'resist' ? .8 : 0;
    if (this.segment.part !== '发力') return 0;
    const p = this.elapsed / this.segment.seconds;
    const ramp = Math.min(1, p / .32, (1 - p) / .25);
    return ramp * ramp * (3 - 2 * ramp);
  }
  get breath() { return (1 - Math.cos(this.time * Math.PI / 2.4)) / 2; }

  select(phase: PnfPhaseId, single: boolean, current = this.cursor) {
    const info = this.spec.phases[order.indexOf(phase)];
    const moving = this.spec.technique.resistance === 'move';
    const released = moving && !!this.spec.phases[2].relaxSec;
    const start = phase === 'deepen' ? (released ? 'stretch' : 'resist') :
      phase === 'resist' ? 'stretch' : 'setup';
    const sequence = route(current, start, this.spec);
    if (phase === 'stretch' || phase === 'deepen') {
      // When the text prescribes a hold (including the calf's full minute), count
      // it from arrival. A step may instead explicitly include travel in its duration.
      const travel = info.movementSec ?? Math.min(5, info.durationSec * .75);
      sequence.push(leg(start, phase, travel, '进入'));
      sequence.push(hold(phase, info.durationSec - (info.movementSec ?? 0), '保持'));
    } else if (phase === 'resist' && moving) {
      sequence.push(leg('stretch', 'resist', info.durationSec, '发力'));
    } else {
      sequence.push(hold(phase, info.durationSec, phase === 'setup' ? '保持' : '发力'));
    }
    if (info.relaxSec) {
      if (phase === 'resist' && released) {
        const release = Math.min(2.4, info.relaxSec);
        sequence.push(leg('resist', 'stretch', release, '放松'), hold('stretch', info.relaxSec - release, '放松'));
      } else sequence.push(hold(phase, info.relaxSec, '放松'));
    }
    this.phase = phase;
    this.single = single;
    this.playing = true;
    this.completed = false;
    this.segments = sequence.filter(s => s.seconds > 0);
    this.index = this.elapsed = 0;
  }

  setPlaying(playing: boolean) {
    if (playing && !this.segment) {
      const next = this.completed ? order[(order.indexOf(this.phase) + 1) % 4] : this.phase;
      this.select(next, false);
    }
    this.playing = playing;
  }

  advance(seconds: number) {
    if (!this.playing) return;
    while (seconds > 0 && this.segment) {
      const s = this.segment;
      const consumed = Math.min(seconds, s.seconds - this.elapsed);
      this.elapsed += consumed;
      this.time += consumed;
      seconds -= consumed;
      if (this.elapsed < s.seconds) break;
      this.still = { ...s.path, t: s.end };
      this.index++;
      this.elapsed = 0;
      if (this.segment) continue;
      if (this.single) {
        this.playing = false;
        this.completed = true;
      } else this.select(order[(order.indexOf(this.phase) + 1) % 4], false);
    }
  }
}
