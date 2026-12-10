import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

// 포트는 backend/.env의 PORT_ 항목만 읽는다 (DB 접속 정보 등 다른 값은 읽지 않는다).
// 개발 서버는 PORT_FRONTEND, /api/* 요청은 백엔드(PORT_BACKEND)로 넘긴다. 같은 주소에서 요청하므로 CORS 설정이 필요 없다.
export default defineConfig(({ mode }) => {
  // Vite는 frontend/에서 실행한다 (bun run dev). envDir은 실행 위치 기준 상대 경로다.
  const env = loadEnv(mode, "../backend", "PORT_");
  const frontendPort = Number(env.PORT_FRONTEND);
  const backendPort = Number(env.PORT_BACKEND);
  if (!Number.isInteger(frontendPort) || !Number.isInteger(backendPort)) {
    throw new Error("backend/.env의 PORT_FRONTEND, PORT_BACKEND가 필요합니다");
  }

  return {
    plugins: [react(), tailwindcss()],
    server: {
      port: frontendPort,
      strictPort: true,
      proxy: {
        "/api": {
          target: `http://127.0.0.1:${backendPort}`,
          rewrite: (path) => path.replace(/^\/api/, ""),
        },
      },
    },
  };
});
