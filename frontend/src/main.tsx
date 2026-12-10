import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ApiError, getPost, getPosts, getStatus, type CollectorStatus, type Post } from "./api";

// 1단계: API 연결 확인용 임시 화면. 상태, 최근 게시글 3개, 그중 첫 글의 단건 조회 결과를 보여 준다.
// 목록·상세·상태 화면은 다음 단계에서 이 자리를 대신한다.

function ConnectionCheck() {
  const [status, setStatus] = useState<CollectorStatus | null>(null);
  const [posts, setPosts] = useState<Post[]>([]);
  const [single, setSingle] = useState<Post | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      try {
        setStatus(await getStatus(controller.signal));
        const page = await getPosts({ limit: 3 }, null, controller.signal);
        setPosts(page.posts);
        if (page.posts[0]) setSingle(await getPost(page.posts[0].uri, controller.signal));
      } catch (e) {
        if (controller.signal.aborted) return;
        setError(e instanceof ApiError ? `${e.status} ${e.message}` : String(e));
      }
    })();
    return () => controller.abort();
  }, []);

  return (
    <main style={{ fontFamily: "sans-serif", padding: 16 }}>
      <h1>Post Collector API 연결 확인</h1>
      {error && <p style={{ color: "crimson" }}>오류: {error}</p>}
      <h2>GET /status</h2>
      <pre>{status ? JSON.stringify(status, null, 2) : "불러오는 중"}</pre>
      <h2>GET /posts?limit=3</h2>
      <ul>
        {posts.map((p) => (
          <li key={p.uri}>
            {p.created_at} {p.status} {String(p.record.text ?? "").slice(0, 60)}
          </li>
        ))}
      </ul>
      <h2>GET /posts?uri=(첫 글)</h2>
      <pre>{single ? JSON.stringify({ uri: single.uri, type: single.type, status: single.status }, null, 2) : "-"}</pre>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ConnectionCheck />
  </StrictMode>,
);
