// Mesmas regras de ai-service/app/vision/portal_counter.py::validate_lines,
// para o backend recusar uma linha que a IA também recusaria.

export type Point = [number, number];
export type Line = [Point, Point];

const midpoint = (l: Line): Point => [(l[0][0] + l[1][0]) / 2, (l[0][1] + l[1][1]) / 2];
const cross = (a: Point, b: Point, p: Point) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
const dist = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1]);

export function validateLines(entry: Line, confirmation: Line): string | null {
  for (const line of [entry, confirmation]) {
    if (line.length !== 2 || line.some((p) => p.length !== 2 || p.some((c) => !(c >= 0 && c <= 1)))) {
      return 'As linhas precisam de dois pontos [x,y] normalizados em 0..1';
    }
    if (dist(line[0], line[1]) < 0.025) return 'As linhas estão curtas demais';
  }
  if (dist(midpoint(entry), midpoint(confirmation)) < 0.025) return 'Afaste a linha de confirmação da entrada';
  if (Math.abs(cross(entry[0], entry[1], midpoint(confirmation))) < 0.0008) return 'As linhas não delimitam uma área de passagem';
  if (Math.abs(cross(confirmation[0], confirmation[1], midpoint(entry))) < 0.0008) return 'As linhas não delimitam uma área de passagem';
  const quad: Point[] = [entry[0], entry[1], confirmation[1], confirmation[0]];
  const sides = quad.map((a, i) => cross(a, quad[(i + 1) % 4], quad[(i + 2) % 4]));
  if (!(sides.every((s) => s > 1e-5) || sides.every((s) => s < -1e-5))) {
    return 'Linhas cruzadas: mantenha as extremidades esquerda e direita na mesma ordem';
  }
  return null;
}
