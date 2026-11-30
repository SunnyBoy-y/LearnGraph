import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { StreamUI } from "./src/components/chat/stream-ui";
import "./src/index.css";

const layouts = ["gallery", "bento", "image_text", "comparison", "figure", "thumbnail"];
const media = ["湖景", "古村", "湖畔"].map((title, i) => ({
  url: `https://example.com/photo-${i}.png`, source_url: `https://example.com/place-${i}`,
  file_id: `fixture-${i}`, title, attribution: "浏览器测试占位图", width: 400, height: 300,
}));
const fetchImpl = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.includes("/stream-ticket") && url.includes("fixture-")) return Response.json({ ticket: "fixture" });
  if (url.includes("/save-to-library") && url.includes("fixture-")) return Response.json({});
  return fetchImpl(input, init);
};
function Preview() {
  const [width, setWidth] = useState(760);
  const [ready, setReady] = useState(false);
  const [action, setAction] = useState("");
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => setReady(true), 900);
    return () => clearTimeout(timer);
  }, [ready]);
  return <main style={{ margin: "auto", padding: 12, maxWidth: width }}>
    <nav>{[[760, "桌面"], [390, "手机"], [270, "侧栏"]].map(([w, text]) => <button key={w} type="button" onClick={() => setWidth(Number(w))}>{text} </button>)} <button onClick={() => setReady(false)}>重播</button></nav>
    <output>{action}</output>
    {layouts.map(layout => <StreamUI key={layout} partId={layout} onAction={act => setAction(String(act.payload.fileId))} data={{
      protocol: "suip/0.1", block_id: layout, component: "image_block", revision: 1, state: ready ? "completed" : "streaming",
      props: { title: layout, image_layout: layout, query: "宁波东钱湖" }, resource_state: ready ? "ready" : "pending",
      image_items: media.slice(0, layout === "comparison" ? 2 : ["figure", "thumbnail"].includes(layout) ? 1 : 3).map((image, i) => ({
        id: `item-${i}`, title: image.title, description: "本地测试占位图，用于检查图文排版。", resource_state: ready ? "ready" : "pending", media: ready ? image : null,
      })),
    }} />)}
  </main>;
}
createRoot(document.getElementById("root")!).render(<Preview />);
