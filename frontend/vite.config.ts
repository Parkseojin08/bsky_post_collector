import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

// 포트는 backend/.env의 PORT_ 항목만 읽는다 (DB 접속 정보 등 다른 값은 읽지 않는다).
// 개발 서버는 PORT_FRONTEND. /api/status는 수집기(PORT_COLLECTOR), 그 밖의 /api/* 는 조회 API(PORT_BACKEND)로 넘긴다.
// 같은 주소에서 요청하므로 CORS 설정이 필요 없다.
export default defineConfig(({ mode }) => {
  // Vite는 frontend/에서 실행한다 (bun run dev). envDir은 실행 위치 기준 상대 경로다.
  const env = loadEnv(mode, "../backend", "PORT_");
  const frontendPort = Number(env.PORT_FRONTEND);
  const backendPort = Number(env.PORT_BACKEND);
  const collectorPort = Number(env.PORT_COLLECTOR);
  const valid = (port: number) => Number.isInteger(port) && port > 0;
  if (!valid(frontendPort) || !valid(backendPort) || !valid(collectorPort)) {
    throw new Error("backend/.env의 PORT_FRONTEND, PORT_BACKEND, PORT_COLLECTOR가 필요합니다");
  }

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: frontendPort,
      strictPort: true,
      // 앞에 적은 규칙이 먼저 맞는다. /api/status를 /api보다 앞에 둔다.
      proxy: {
        "/api/status": {
          target: `http://127.0.0.1:${collectorPort}`,
          rewrite: (path) => path.replace(/^\/api/, ""),
        },
        "/api": {
          target: `http://127.0.0.1:${backendPort}`,
          rewrite: (path) => path.replace(/^\/api/, ""),
        },
      },
    },
  };
});
