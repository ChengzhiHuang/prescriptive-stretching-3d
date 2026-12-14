// Authored playback paths, shared by the skin CCD and tissue samplers.
export function posePaths(spec) {
  const paths = [['setup','stretch'],['stretch','resist'],['resist','deepen'],['deepen','setup'],['setup','mistake']];
  if (spec.technique.resistance === 'move' && spec.phases[2].relaxSec) paths.push(['stretch','deepen'], ['resist','stretch']);
  if (spec.returnBend) paths.push(['stretch','setup']);
  return paths;
}
