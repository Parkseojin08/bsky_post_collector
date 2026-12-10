import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type ProxyOptions } from "vite";

// 포트는 루트 .env(포트만 둔다)의 PORT_ 항목만 읽는다. DB 주소 등 비밀값은 backend/.env에 따로 있어 프론트는 읽지 않는다.
// 개발 서버는 PORT_FRONTEND. /api/collectors/{포트}/status는 그 포트의 수집기, 그 밖의 /api/* 는 조회 API(PORT_BACKEND)로 넘긴다.
// 수집기는 여러 개 띄울 수 있고, 화면은 PORT_COLLECTORS(쉼표로 나눈 목록)의 수집기를 모두 본다.
// /api/supervisor/* 는 관리 창구(bun run collectors, PORT_SUPERVISOR)로 넘긴다. PORT_SUPERVISOR가 없으면 켜고 끄기를 쓰지 않는다.
// 같은 주소에서 요청하므로 CORS 설정이 필요 없다.
export default defineConfig(({ mode }) => {
  // Vite는 frontend/에서 실행한다 (bun run dev). envDir은 실행 위치 기준 상대 경로다.
  const env = loadEnv(mode, "..", "PORT_");
  const isPort = (port: number) => Number.isInteger(port) && port > 0 && port <= 65535;
  const frontendPort = Number(env.PORT_FRONTEND);
  const backendPort = Number(env.PORT_BACKEND);
  const collectorPorts = (env.PORT_COLLECTORS ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map(Number);
  if (
    !isPort(frontendPort) ||
    !isPort(backendPort) ||
    collectorPorts.length === 0 ||
    !collectorPorts.every(isPort) ||
    new Set(collectorPorts).size !== collectorPorts.length
  ) {
    throw new Error("루트 .env의 PORT_FRONTEND, PORT_BACKEND, PORT_COLLECTORS(예: 3001,3002,3003)가 필요합니다");
  }

  const supervisorText = env.PORT_SUPERVISOR?.trim() ?? "";
  const supervisorPort = supervisorText === "" ? null : Number(supervisorText);
  if (supervisorPort !== null && !isPort(supervisorPort)) throw new Error("루트 .env의 PORT_SUPERVISOR가 올바르지 않습니다");

  // 앞에 적은 규칙이 먼저 맞는다. 수집기·관리 창구 규칙을 /api보다 앞에 둔다. 끝의 /까지 넣어 3001이 30010과 섞이지 않게 한다.
  const proxy: Record<string, ProxyOptions> = {};
  if (supervisorPort !== null) {
    proxy["/api/supervisor/"] = {
      target: `http://127.0.0.1:${supervisorPort}`,
      rewrite: (path) => path.replace("/api/supervisor", ""),
    };
  }
  for (const port of collectorPorts) {
    proxy[`/api/collectors/${port}/`] = {
      target: `http://127.0.0.1:${port}`,
      rewrite: (path) => path.replace(`/api/collectors/${port}`, ""),
    };
  }
  proxy["/api"] = {
    target: `http://127.0.0.1:${backendPort}`,
    rewrite: (path) => path.replace(/^\/api/, ""),
  };

  return {
    plugins: [react(), tailwindcss()],
    // 화면이 물어볼 수집기 포트 목록 (src/api.ts의 COLLECTOR_PORTS)
    define: { __COLLECTOR_PORTS__: JSON.stringify(collectorPorts), __SUPERVISOR_ENABLED__: JSON.stringify(supervisorPort !== null) },
    server: { port: frontendPort, strictPort: true, proxy },
  };
});
