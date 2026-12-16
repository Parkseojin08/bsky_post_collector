import type { Server } from "node:http";
import { join } from "node:path";
import { startSupervisorServer } from "./api/supervisor-server";

// 감독 프로세스 (bun run collectors): PORT_COLLECTORS의 포트마다 수집기 프로세스(collector --port N)를 하나씩 띄운다.
// 출력은 줄마다 [포트]를 붙여 한 터미널에 모은다. 관리 창구 포트가 있으면 목록·켜기·끄기를 이 컴퓨터에서만 열어
// 화면의 상태 탭에서 수집기를 켜고 끌 수 있다. 수집기를 모두 꺼도 이 프로세스는 Ctrl+C까지 남는다 (화면에서 다시 켤 수 있게).

export interface SupervisorOptions {
  /** 수집기 상태 포트 목록 (.env PORT_COLLECTORS) */
  ports: number[];
  /** 관리 창구 포트 (.env PORT_SUPERVISOR). 없으면 관리 창구를 열지 않는다. */
  managementPort: number | undefined;
  /** 자식으로 실행할 진입점 파일 (src/index.ts) */
  entry: string;
}

interface ManagedChild {
  proc: ReturnType<typeof Bun.spawn>;
  startedAt: Date;
  stopping: boolean;
}

/** 띄운 수집기 프로세스. 포트 → 프로세스. */
const managed = new Map<number, ManagedChild>();
let ports: number[] = [];
let entry = "";
let server: Server | undefined;
/** 감독 프로세스를 끄는 중인지 (마지막 수집기가 끝나면 이 프로세스도 끝낸다) */
let exiting = false;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 자식 프로세스 출력을 줄 단위로 읽어 앞에 prefix를 붙여 쓴다 (여러 수집기 출력이 한 줄 안에서 섞이지 않게). */
async function pipeLines(stream: ReadableStream<Uint8Array>, prefix: string, out: NodeJS.WriteStream): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const bytes of stream) {
    const lines = (rest + decoder.decode(bytes, { stream: true })).split(/\r?\n/);
    rest = lines.pop() ?? "";
    for (const line of lines) out.write(`${prefix}${line}\n`);
  }
  if (rest) out.write(`${prefix}${rest}\n`);
}

/** `collector --port N` 자식 프로세스를 띄운다. 출력은 줄마다 [포트]를 붙여 이 터미널에 모은다. */
function spawnCollector(port: number): void {
  // 자식은 진입점을 collector 모드로 실행한다. 환경 변수(두 .env에서 읽은 값 포함)는 부모 것을 물려받는다.
  const proc = Bun.spawn([process.execPath, entry, "collector", "--port", String(port)], {
    cwd: join(import.meta.dir, ".."),
    stdout: "pipe",
    stderr: "pipe",
  });
  const child: ManagedChild = { proc, startedAt: new Date(), stopping: false };
  managed.set(port, child);
  void pipeLines(proc.stdout, `[${port}] `, process.stdout);
  void pipeLines(proc.stderr, `[${port}] `, process.stderr);
  void proc.exited.then((code) => {
    if (managed.get(port) === child) managed.delete(port);
    console.log(`[collectors] ${port} 수집기 종료 (코드 ${code})`);
    if (exiting && managed.size === 0) {
      console.log("[collectors] 모든 수집기 종료");
      process.exit(0);
    }
  });
}

/**
 * 수집기 하나를 끈다. 먼저 그 수집기의 POST /shutdown으로 정리하며 끝내게 하고(수집 중지 → 서버 닫기 → DB 닫기),
 * 10초 안에 끝나지 않으면 강제로 끝낸다.
 */
async function stopManaged(port: number): Promise<"ok" | "stopped"> {
  const child = managed.get(port);
  if (!child) return "stopped";
  if (!child.stopping) {
    child.stopping = true;
    try {
      await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST", signal: AbortSignal.timeout(3000) });
    } catch {
      // 상태 서버가 아직 안 떴거나 이미 닫히는 중. 아래에서 끝나기를 기다린다.
    }
  }
  const exited = await Promise.race([child.proc.exited.then(() => true), sleep(10_000).then(() => false)]);
  if (!exited) {
    console.log(`[collectors] ${port} 수집기가 10초 안에 끝나지 않아 강제 종료`);
    child.proc.kill("SIGKILL");
    await child.proc.exited;
  }
  return "ok";
}

/** 수집기를 모두 띄우고, 관리 창구 포트가 있으면 관리 창구를 연다. */
export async function runSupervisor(options: SupervisorOptions): Promise<void> {
  ports = options.ports;
  entry = options.entry;
  if (ports.length === 0) throw new Error("PORT_COLLECTORS가 없습니다 (.env 확인, 예: 3001,3002,3003)");
  console.log(`[collectors] 수집기 ${ports.length}개 시작: ${ports.join(", ")}`);
  for (const port of ports) spawnCollector(port);

  if (options.managementPort === undefined) {
    console.warn("[collectors] PORT_SUPERVISOR가 없어 관리 창구를 열지 않습니다 (화면에서 켜고 끌 수 없음)");
    return;
  }
  server = await startSupervisorServer(options.managementPort, {
    list: () =>
      ports.map((port) => {
        const child = managed.get(port);
        return {
          port,
          running: child !== undefined,
          stopping: child?.stopping ?? false,
          pid: child?.proc.pid ?? null,
          started_at: child?.startedAt.toISOString() ?? null,
        };
      }),
    start: (port) => {
      if (!ports.includes(port)) return "unknown";
      if (managed.has(port)) return "running";
      console.log(`[collectors] ${port} 수집기 켜기 (화면 요청)`);
      spawnCollector(port);
      return "ok";
    },
    stop: async (port) => {
      if (!ports.includes(port)) return "unknown";
      if (!managed.has(port)) return "stopped";
      console.log(`[collectors] ${port} 수집기 끄기 (화면 요청)`);
      return stopManaged(port);
    },
  });
}

/**
 * 감독 프로세스의 종료: 관리 창구를 닫고 모든 수집기를 끈다 (각각 정리하며 끝내고, 10초 안에 안 끝나면 강제).
 * Ctrl+C는 같은 터미널의 수집기에게도 가지만, /shutdown 요청도 보내 확실히 끝낸다.
 */
export async function stopSupervisor(signal: string): Promise<void> {
  exiting = true;
  console.log(`[collectors] ${signal} 받음, 수집기 ${managed.size}개 종료`);
  server?.close();
  if (managed.size === 0) process.exit(0);
  await Promise.all([...managed.keys()].map((port) => stopManaged(port)));
  console.log("[collectors] 모든 수집기 종료");
  process.exit(0);
}
