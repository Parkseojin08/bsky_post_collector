// 실행 설정: 명령줄 인자와 .env 값을 읽고 검사한다.
// 이 파일은 불러와도 아무것도 실행하지 않는다 (테스트에서 함수만 불러 쓸 수 있게).
// .env를 읽는 함수는 env를 인자로 받는다. 기본값은 process.env, 테스트는 직접 만든 값을 넘긴다.

type Env = Record<string, string | undefined>;

export const RECOVER_USAGE = "사용법: bun run recover --after-seq <seq>  (아카이브 처음부터는 --after-seq 0)";
export const MODE_USAGE =
  "사용법: bun run collector [--port N] | bun run collectors | bun run api | bun run recover --after-seq <seq> [--port N]";

export type Mode = { kind: "collector"; afterSeq?: number } | { kind: "collectors" } | { kind: "api" };

/** 실행 방식. recover는 시작 지점이 정해진 collector다. */
export function parseMode(argv: string[]): Mode {
  const recover = parseRecoverArgs(argv);
  if (recover) return { kind: "collector", afterSeq: recover.afterSeq };
  if (argv.includes("collectors")) return { kind: "collectors" };
  if (argv.includes("collector")) return { kind: "collector" };
  if (argv.includes("api")) return { kind: "api" };
  throw new Error(`실행 방식이 없습니다. ${MODE_USAGE}`);
}

/** 명령 인자. recover가 아니면 undefined, recover인데 --after-seq가 잘못되면 예외. */
export function parseRecoverArgs(argv: string[]): { afterSeq: number } | undefined {
  if (!argv.includes("recover")) return undefined;
  const i = argv.indexOf("--after-seq");
  const value = i >= 0 ? argv[i + 1] : undefined;
  // 1e15 이상은 v2 cursor에서 시각(unix µs)으로 해석되므로 받지 않는다.
  if (value === undefined || !/^\d+$/.test(value) || Number(value) >= 1e15) {
    throw new Error(`--after-seq가 없거나 올바르지 않습니다. ${RECOVER_USAGE}`);
  }
  return { afterSeq: Number(value) };
}

export const isPort = (n: number) => Number.isInteger(n) && n > 0 && n <= 65535;

/** .env의 포트 값. 없거나 잘못되면 예외. */
export function readPort(name: string, env: Env = process.env): number {
  const port = Number(env[name]);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`${name}가 올바르지 않습니다 (.env 확인)`);
  }
  return port;
}

/** .env PORT_COLLECTORS (예: 3001,3002,3003). 없으면 빈 목록, 형식이 틀리면 예외. */
export function readCollectorPorts(env: Env = process.env): number[] {
  const text = env.PORT_COLLECTORS?.trim();
  if (!text) return [];
  const ports = text.split(",").map((part) => Number(part.trim()));
  if (!ports.every(isPort) || new Set(ports).size !== ports.length) {
    throw new Error("PORT_COLLECTORS가 올바르지 않습니다. 쉼표로 나눈 서로 다른 포트 번호 (예: 3001,3002,3003). (.env 확인)");
  }
  return ports;
}

/** 관리 창구 포트 (.env PORT_SUPERVISOR). 비어 있으면 undefined (관리 창구를 열지 않음), 잘못되면 예외. */
export function readSupervisorPort(env: Env = process.env): number | undefined {
  return env.PORT_SUPERVISOR?.trim() ? readPort("PORT_SUPERVISOR", env) : undefined;
}

/** 수집기 상태 포트: --port N, 없으면 PORT_COLLECTORS의 첫 번째. 목록에 없는 포트면 화면에 보이지 않는다고 알린다. */
export function collectorPort(argv: string[], env: Env = process.env): number {
  const ports = readCollectorPorts(env);
  const i = argv.indexOf("--port");
  if (i < 0) {
    const first = ports[0];
    if (first === undefined) throw new Error(`--port도 PORT_COLLECTORS도 없습니다. ${MODE_USAGE}`);
    return first;
  }
  const port = Number(argv[i + 1]);
  if (!/^\d+$/.test(argv[i + 1] ?? "") || !isPort(port)) throw new Error(`--port 값이 올바르지 않습니다. ${MODE_USAGE}`);
  if (!ports.includes(port)) console.warn(`[main] 포트 ${port}는 PORT_COLLECTORS에 없어 화면의 상태 탭에 나오지 않습니다`);
  return port;
}
