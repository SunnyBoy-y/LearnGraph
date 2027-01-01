import { useId } from "react";
import type { Diagram, Point, Stroke } from "@/types/practice";

function curvePoints(stroke: Stroke): Point[] {
  if (stroke.kind !== "polynomial" && stroke.kind !== "shade") return stroke.points;
  const [[start], [end]] = stroke.points;
  const sample = (coeffs: number[]) =>
    Array.from({ length: 161 }, (_, i): Point => {
      const x = start + ((end - start) * i) / 160;
      return [x, coeffs.reduceRight((y, coefficient) => y * x + coefficient, 0)];
    });
  const top = sample(stroke.coefficients);
  return stroke.kind === "shade" ? [...top, ...sample(stroke.lower).reverse()] : top;
}

export function PracticeDrawing({ diagram, overlay = [], image = false }: { diagram: Diagram; overlay?: Stroke[]; image?:boolean }) {
  const id = useId();
  const [left, bottom, right, top] = diagram.bounds;
  const scale = image ? 4 : Math.min(440 / (right - left), 282 / (top - bottom));
  const width = (right - left) * scale + (image ? 0 : 64);
  const height = (top - bottom) * scale + (image ? 0 : 46);
  const x = (v: number) => (image ? 0 : 32) + (v - left) * scale;
  const y = (v: number) => image ? v * scale : 23 + (top - v) * scale;
  return (
    <svg className="pr-plot" preserveAspectRatio={image ? "none" : "xMidYMid meet"} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={diagram.description}>
      <defs>
        <marker
          id={id}
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="6"
          markerHeight="6"
          orient="auto-start-reverse"
        >
          <path d="M 0 0 L 10 5 L 0 10" fill="none" stroke="context-stroke" />
        </marker>
      </defs>
      {diagram.axes && (
        <g stroke="currentColor" strokeWidth="1.25" fill="currentColor">
          <line x1={x(left)} x2={x(right)} y1={y(0)} y2={y(0)} markerEnd={`url(#${id})`} />
          <line x1={x(0)} x2={x(0)} y1={y(bottom)} y2={y(top)} markerEnd={`url(#${id})`} />
          <g fontStyle="italic" stroke="none">
            <text x={x(right) + 5} y={y(0) + 12}>
              x
            </text>
            <text x={x(0) - 14} y={y(top)}>
              y
            </text>
            <text x={x(0) - 16} y={y(0) + 17}>
              O
            </text>
          </g>
        </g>
      )}
      {[...diagram.strokes, ...overlay].map((stroke, index) => {
        const points = curvePoints(stroke);
        const [cx, cy] = points[0];
        const [lx, ly] = stroke.points.at(-1)!;
        const polygon = stroke.kind === "polygon" || stroke.kind === "shade";
        const Shape = polygon ? "polygon" : "polyline";
        return (
          <g
            key={index}
            className={`pr-${stroke.color}`}
            stroke="currentColor"
            fill="currentColor"
            strokeWidth={index < diagram.strokes.length ? 1.8 : 2.6}
            strokeDasharray={stroke.dashed ? "5 4" : undefined}
          >
            {stroke.kind === "dot" ? (
              <circle cx={x(cx)} cy={y(cy)} r="3" />
            ) : stroke.kind === "circle" ? (
              <circle cx={x(cx)} cy={y(cy)} r={Math.hypot(cx - lx, cy - ly) * scale} fill="none" />
            ) : (
              <Shape
                points={points.map(([px, py]) => `${x(px)},${y(py)}`).join(" ")}
                fillOpacity={polygon ? 0.16 : 0}
                markerEnd={stroke.kind === "arrow" ? `url(#${id})` : undefined}
              />
            )}
            {stroke.label && (
              <text
                x={x(lx) + (lx > (left + right) / 2 ? -6 : 6)}
                y={y(ly) - 7}
                textAnchor={lx > (left + right) / 2 ? "end" : "start"}
                stroke="none"
              >
                {stroke.label}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}
