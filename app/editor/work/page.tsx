import { Suspense } from "react";
import OwnVideoProjectEditor from "../OwnVideoProjectEditor";

export default function VideoProjectPage() {
  return <Suspense fallback={<main className="platform-page"><p role="status">正在读取私有视频工程…</p></main>}>
    <OwnVideoProjectEditor />
  </Suspense>;
}
