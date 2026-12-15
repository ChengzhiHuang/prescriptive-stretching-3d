#!/usr/bin/env bash
# Run from web/. Capture the actual old material boundary before the
# contour correction, with no dependency on the Git history during CI.
set -euo pipefail
ref=8f7f38a85106d00ec0ef2dcef9a67b11822b5215
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
git archive "$ref" src | tar -x -C "$scratch"
ln -s "$PWD/node_modules" "$scratch/node_modules"
file="$PWD/scripts/anatomy/cage/fold-v8.f64.gz"
cd "$scratch"
node_modules/.bin/esbuild --bundle --platform=node --format=esm --sourcefile=record.mjs --outfile=record.mjs <<'JS'
import {readFileSync, writeFileSync} from 'node:fs';
import {gzipSync} from 'node:zlib';
import {Vector3} from 'three';
import {loadHumanSurface} from './src/engine/HumanSurface';
import {HumanRig, sampleTransition} from './src/engine/HumanRig';
import {ALL_STRETCH_3D_LIST} from './src/data/stretches/index';
const bytes=readFileSync('src/assets/human.glb');
const rig=new HumanRig();
rig.attachSurface(await loadHumanSurface(Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset+bytes.length))));
const mesh=rig.root.getObjectByName('HumanSurface');
const frames=[];
for (let i=52; i<=58; i++) {
  rig.applyPose(sampleTransition(ALL_STRETCH_3D_LIST[26], 'setup', 'mistake', i/100));
  const xyz=new Float64Array(mesh.geometry.attributes.position.count*3);
  mesh.writeBoundary(xyz,new Vector3());
  frames.push(Buffer.from(xyz.buffer));
}
writeFileSync(process.argv[2],gzipSync(Buffer.concat(frames),{level:9}));
JS
node record.mjs "$file"
