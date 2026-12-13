import { Fragment } from "react";
import remarkParse from "remark-parse";
import { unified } from "unified";

const parser = unified().use(remarkParse);
const fenceStart = /^[ \t]{0,3}(?:`{3,}|~{3,})/m;

function StemField({ text, isTitle = false }: { text: string; isTitle?: boolean }) {
  const Text = isTitle ? "p" : "span";
  const renderText = (value: string) => <Text className="option-group__stem-text">{value}</Text>;

  if (!fenceStart.test(text)) return renderText(text);

  const blocks = [];
  let offset = 0;
  for (const node of parser.parse(text).children) {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (node.type !== "code" || start == null || end == null ||
      !/^(?:`{3,}|~{3,})/.test(text.slice(start, end))) {
      continue;
    }
    const preceding = text.slice(offset, start).replace(/\r?\n[ \t]*$/, "");
    blocks.push(
      <Fragment key={start}>
        {preceding.trim() ? renderText(preceding) : null}
        <pre className="option-group__code"><code>{node.value}</code></pre>
      </Fragment>,
    );
    offset = end;
  }

  if (!blocks.length) return renderText(text);
  const remaining = text.slice(offset).replace(/^\r?\n/, "");
  return <>{blocks}{remaining.trim() ? renderText(remaining) : null}</>;
}

export function QuestionStem({ title, description }: { title: string; description?: string }) {
  return (
    <div>
      <StemField isTitle text={title} />
      {description ? <StemField text={description} /> : null}
    </div>
  );
}
