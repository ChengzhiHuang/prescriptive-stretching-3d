"""Inspect all authored paths with IPC Toolkit. Produce a contact inventory,
including unresolved cases. --strict fails on the first nonempty report.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'scripts'))
import scan_budget

scan_budget.limit_native_threads()

import ipctk as ipc
import numpy as np


def check_mistake_rates(mesh, labels, poses, number):
    # Stage3D enters and leaves the mistake over 1.2 seconds without breathing.
    # At 60 Hz all three rates land on a common 144-step grid. A straight
    # chord between distant samples can cut across the authored wrist arc.
    indices = {label: i for i, label in enumerate(labels)}
    route = [indices[f'{number}/setup-mistake/{j}'] for j in range(145)]
    counts = {}
    for speed, stride in ((.5, 1), (1., 2), (1.5, 3)):
        samples = route[::stride]
        for direction, order in (('enter', samples), ('return', samples[::-1])):
            key = f'{speed:g}x-{direction}'
            counts[key] = len(order) - 1
            # The regular sweep already checked every static pose and every
            # adjacent forward interval, including the full 0.5x entry.
            if stride == 1 and direction == 'enter':
                continue
            previous = np.asfortranarray(poses[order[0]])
            for i in order[1:]:
                current = np.asfortranarray(poses[i])
                if not ipc.is_step_collision_free(mesh, previous, current):
                    raise ValueError(f'Mistake playback collision: {key} ending at {labels[i]}')
                previous = current
    return counts


def sweep(path, steps, exercises, replay=False, mistake_rates=False):
    script = path / 'export.mjs'
    exporter = 'replayCycle.mjs' if replay else 'surfaceSamples.mjs'
    subprocess.run(['node_modules/.bin/esbuild', 'src/scripts/' + exporter,
                    '--bundle', '--platform=node', '--format=esm', '--outfile=' + str(script)], check=True)
    # Use bounded batches so even a detailed sweep fits in a temporary directory.
    results, cycles, rates = {}, {}, {}
    for batch in range(0, len(exercises), 4):
        ids = ','.join(str(i) for i in exercises[batch:batch+4])
        subprocess.run(['node', script, path, ids, str(steps)], check=True)
        meta = json.loads((path / 'index.json').read_text())
        labels = meta['frames']
        if replay:
            if meta['rate'] != 60 or sorted(meta['cycles']) != sorted(ids.split(',')):
                raise ValueError('Unexpected playback coverage')
            cycles.update(meta['cycles'])
            expected_frames = [f'{n}/playback/{j}' for n in ids.split(',') for j in range(cycles[n]['frames'])]
            if labels != expected_frames:
                raise ValueError('Missing or reordered playback frame')
        faces = np.fromfile(path / 'faces.u32', '<u4').reshape(-1, 3).astype(np.int32)
        bind = np.fromfile(path / 'bind.f32', '<f4').reshape(-1, 3).astype(float)
        poses = np.memmap(path / 'poses.f64', mode='r', dtype='<f8', shape=(len(labels), *bind.shape))
        edges = np.sort(faces[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2), axis=1)
        mesh = ipc.CollisionMesh(bind, np.unique(edges, axis=0), faces)
        expected = {'setup-stretch', 'stretch-resist', 'resist-deepen', 'deepen-setup', 'setup-mistake'}
        for number in ([] if replay else ids.split(',')):
            routes = {label.split('/')[1] for label in labels if label.startswith(number + '/')}
            if not expected <= routes:
                raise ValueError(f'#{number} missing paths: {expected - routes}')
            for route in routes:
                prefix = f'{number}/{route}/'
                if [label for label in labels if label.startswith(prefix)] != [prefix + str(j) for j in range(steps + 1)]:
                    raise ValueError(f'Incomplete sampling for {prefix}')
        for label, pose in zip(labels, poses):
            if label == 'neutral':
                continue
            number, route, index = label.split('/')
            index = int(index)
            paths = results.setdefault(number, {})
            record = paths.setdefault(route, {'static': [], 'swept': []})
            if not np.isfinite(pose).all():
                raise ValueError('Non-finite coordinates at ' + label)
            current = np.asfortranarray(pose)
            if ipc.has_intersections(mesh, current):
                record['static'].append(index)
            if index and not ipc.is_step_collision_free(mesh, previous, current):
                record['swept'].append(index)
            previous = current
        if mistake_rates:
            for number in ids.split(','):
                rates[number] = check_mistake_rates(mesh, labels, poses, number)
        del poses
        print('Scanned', ids, flush=True)
    if set(results) != set(map(str, exercises)):
        raise ValueError('The exported catalogue is incomplete')
    if replay:
        return {'fps': 60, 'cycles': cycles, 'exercises': results}
    report = {'steps': steps, 'breath': float(os.environ.get('STRETCH_BREATH', 0)), 'exercises': results}
    if mistake_rates:
        report['mistakeIntervals60Hz'] = rates
    return report


def compare(current, baseline):
    """Fail when any tracked path acquires more intersections or swept contacts.
    A newly clean path cannot compensate for a regression on another path.
    """
    if current['steps'] != baseline['steps']:
        raise ValueError('Use the same number of intervals as the reference inventory')
    if current['breath'] != baseline.get('breath', 0):
        raise ValueError('Use the same breathing state as the reference inventory')
    failures = []
    for number, paths in current['exercises'].items():
        ref = baseline['exercises'].get(number, {})
        if not ref.keys() <= paths.keys():
            failures.append(f'#{number} missing paths: {sorted(ref.keys() - paths.keys())}')
        for path, values in paths.items():
            for test in ('static', 'swept'):
                limit = len(ref.get(path, {}).get(test, []))
                found = len(values[test])
                if found > limit:
                    failures.append(f'#{number} {path} {test}: {limit} -> {found}')
    if failures:
        raise ValueError('Contact regressions:\n' + '\n'.join(failures))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    sampling = parser.add_mutually_exclusive_group()
    sampling.add_argument('--steps', type=int, default=10)
    sampling.add_argument('--replay', action='store_true', help='Run an uninterrupted 60 Hz playback cycle with breathing and contraction')
    sampling.add_argument('--mistake-rates', action='store_true',
                          help='Check 144 steps and both directions of mistake playback at all three speeds')
    parser.add_argument('--threads', type=int, help='Limit IPC worker threads during parallel atlas checks')
    parser.add_argument('--strict', action='store_true', help='Reject any static or swept contact')
    parser.add_argument('--output', type=Path, default=Path('contact-survey.json'))
    parser.add_argument('--baseline', type=Path, help='Check every selected path against a reference inventory')
    parser.add_argument('--ids', type=int, nargs='+', default=list(range(1, 41)),
                        help='Recheck selected exercise numbers (default: all 40)')
    args = parser.parse_args()
    if args.mistake_rates:
        if not args.strict or args.baseline or float(os.environ.get('STRETCH_BREATH', 0)) != 0:
            parser.error('Mistake playback requires --strict, zero breathing and no baseline')
        args.steps = 144
    if args.replay and args.baseline:
        parser.error('A playback cycle cannot be compared with a fixed-step path inventory')
    if any(i < 1 or i > 40 for i in args.ids):
        parser.error('Exercise numbers must be between 1 and 40')
    if args.steps < 2:
        parser.error('Each path needs at least two intervals')
    if args.threads is not None and args.threads < 1:
        parser.error('The IPC thread limit must be positive')
    scan_budget.reserve()
    ipc.set_num_threads(scan_budget.workers(args.threads or scan_budget.MAX_WORKERS))
    if args.baseline and args.baseline.resolve() == args.output.resolve():
        parser.error('Choose a separate output for the new measurements')
    baseline = json.loads(args.baseline.read_text()) if args.baseline else None
    with TemporaryDirectory(prefix='stretch-contact-') as tmp:
        report = sweep(Path(tmp), args.steps, sorted(set(args.ids)), args.replay, args.mistake_rates)
    args.output.write_text(json.dumps(report, indent=1)+'\n')
    for name in ['static', 'swept']:
        counts = {n:sum(len(v[name]) for v in paths.values()) for n, paths in report['exercises'].items()}
        print(name, 'frames or intervals with contacts', sum(counts.values()), 'contact-free exercises',
              [n for n, count in counts.items() if not count])
    if args.strict:
        if args.replay:
            if len(report['cycles']) == 40 and sum(c['bundles'] for c in report['cycles'].values()) != 77:
                raise ValueError('Incomplete playback bundle coverage')
        elif len(report['exercises']) == 40 and sum(map(len, report['exercises'].values())) != 211:
            raise ValueError('Expected exactly 211 authored paths')
        failures = [f'#{n} {route} {test} {samples}'
                    for n, routes in report['exercises'].items() for route, tests in routes.items()
                    for test, samples in tests.items() if samples]
        if failures:
            raise ValueError('Self-intersections or continuous collisions:\n' + '\n'.join(failures))
        paths = sum(map(len, report['exercises'].values()))
        poses = sum(c['frames'] for c in report['cycles'].values()) if args.replay else paths * (args.steps + 1)
        print(f"Passed {len(report['exercises'])} exercises, {paths} paths, "
              f"{poses} poses and {poses - paths} swept intervals")
        if args.mistake_rates:
            rates = report['mistakeIntervals60Hz']
            total = sum(sum(row.values()) for row in rates.values())
            print(f'Mistake playback at 60 Hz: {total} intervals including the 0.5x entry above', rates)
    if baseline is not None:
        compare(report, baseline)
        print('No increase in contacts on any selected path')
