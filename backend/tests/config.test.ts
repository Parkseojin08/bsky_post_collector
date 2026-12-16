import { describe, expect, spyOn, test } from "bun:test";
import {
  collectorPort,
  isPort,
  parseMode,
  parseRecoverArgs,
  readCollectorPorts,
  readPort,
  readSupervisorPort,
} from "../src/config";

// 실행 설정 (src/config.ts): 명령줄 인자와 .env 값 검사. DB를 쓰지 않는다.
// 기준: CLAUDE.md "1단계 실행 방식", "7단계 판단 1"(--after-seq 필수, 기본값 없음),
// "7단계 Claude가 정한 것 (5)"(--after-seq는 1e15 미만), "수집기 여러 개"(PORT_COLLECTORS), "수집기 켜고 끄기"(PORT_SUPERVISOR).

describe("parseMode: 실행 방식", () => {
  test("collector, collectors, api", () => {
    expect(parseMode(["collector"])).toEqual({ kind: "collector" });
    expect(parseMode(["collector", "--port", "3002"])).toEqual({ kind: "collector" });
    expect(parseMode(["collectors"])).toEqual({ kind: "collectors" });
    expect(parseMode(["api"])).toEqual({ kind: "api" });
  });

  test("recover는 시작 지점이 정해진 collector", () => {
    expect(parseMode(["recover", "--after-seq", "123"])).toEqual({ kind: "collector", afterSeq: 123 });
  });

  test("실행 방식이 없으면 예외", () => {
    expect(() => parseMode([])).toThrow("실행 방식이 없습니다");
    expect(() => parseMode(["start"])).toThrow("실행 방식이 없습니다");
  });
});

describe("parseRecoverArgs: --after-seq", () => {
  test("recover가 아니면 undefined", () => {
    expect(parseRecoverArgs(["collector", "--after-seq", "5"])).toBeUndefined();
  });

  test("0과 1e15 바로 아래는 받는다", () => {
    expect(parseRecoverArgs(["recover", "--after-seq", "0"])).toEqual({ afterSeq: 0 });
    expect(parseRecoverArgs(["recover", "--after-seq", "999999999999999"])).toEqual({ afterSeq: 999999999999999 });
  });

  test("없거나 값이 빠지면 예외 (기본값 없음)", () => {
    expect(() => parseRecoverArgs(["recover"])).toThrow("--after-seq가 없거나 올바르지 않습니다");
    expect(() => parseRecoverArgs(["recover", "--after-seq"])).toThrow("--after-seq가 없거나 올바르지 않습니다");
  });

  test("숫자가 아니면 예외 (음수, 소수, 지수 표기, 글자)", () => {
    for (const value of ["-1", "1.5", "1e3", "abc", "12a", " 12"]) {
      expect(() => parseRecoverArgs(["recover", "--after-seq", value])).toThrow("--after-seq가 없거나 올바르지 않습니다");
    }
  });

  test("1e15 이상은 예외 (v2 cursor에서 시각으로 해석됨)", () => {
    expect(() => parseRecoverArgs(["recover", "--after-seq", "1000000000000000"])).toThrow(
      "--after-seq가 없거나 올바르지 않습니다",
    );
  });
});

describe("isPort", () => {
  test("1~65535 정수만", () => {
    expect([1, 3001, 65535].map(isPort)).toEqual([true, true, true]);
    expect([0, -1, 65536, 3001.5, Number.NaN].map(isPort)).toEqual([false, false, false, false, false]);
  });
});

describe("readPort: .env 포트", () => {
  test("양의 정수면 그 값", () => {
    expect(readPort("PORT_BACKEND", { PORT_BACKEND: "3000" })).toBe(3000);
  });

  test("없거나 숫자가 아니거나 1~65535 밖이면 예외", () => {
    for (const env of [{}, { PORT_BACKEND: "" }, { PORT_BACKEND: "abc" }, { PORT_BACKEND: "0" }, { PORT_BACKEND: "-1" }, { PORT_BACKEND: "3000.5" }, { PORT_BACKEND: "65536" }]) {
      expect(() => readPort("PORT_BACKEND", env)).toThrow("PORT_BACKEND가 올바르지 않습니다");
    }
  });
});

describe("readCollectorPorts: PORT_COLLECTORS", () => {
  test("쉼표로 나눈 목록, 앞뒤 공백 허용", () => {
    expect(readCollectorPorts({ PORT_COLLECTORS: "3001,3002,3003" })).toEqual([3001, 3002, 3003]);
    expect(readCollectorPorts({ PORT_COLLECTORS: " 3001 , 3002 " })).toEqual([3001, 3002]);
  });

  test("없거나 비면 빈 목록", () => {
    expect(readCollectorPorts({})).toEqual([]);
    expect(readCollectorPorts({ PORT_COLLECTORS: "  " })).toEqual([]);
  });

  test("포트가 아니거나 중복이면 예외", () => {
    for (const value of ["3001,abc", "3001,,3002", "3001,70000", "3001,3001", "3001;3002"]) {
      expect(() => readCollectorPorts({ PORT_COLLECTORS: value })).toThrow("PORT_COLLECTORS가 올바르지 않습니다");
    }
  });
});

describe("readSupervisorPort: PORT_SUPERVISOR", () => {
  test("있으면 그 포트, 없거나 비면 undefined (관리 창구를 열지 않음)", () => {
    expect(readSupervisorPort({ PORT_SUPERVISOR: "3111" })).toBe(3111);
    expect(readSupervisorPort({})).toBeUndefined();
    expect(readSupervisorPort({ PORT_SUPERVISOR: " " })).toBeUndefined();
  });

  test("값이 잘못되면 예외", () => {
    expect(() => readSupervisorPort({ PORT_SUPERVISOR: "abc" })).toThrow("PORT_SUPERVISOR가 올바르지 않습니다");
  });
});

describe("collectorPort: 수집기 상태 포트", () => {
  const env = { PORT_COLLECTORS: "3001,3002" };

  test("--port가 없으면 PORT_COLLECTORS의 첫 번째", () => {
    expect(collectorPort(["collector"], env)).toBe(3001);
  });

  test("--port가 있으면 그 값", () => {
    expect(collectorPort(["collector", "--port", "3002"], env)).toBe(3002);
  });

  test("목록에 없는 --port도 쓰지만 화면에 안 보인다고 경고", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(collectorPort(["collector", "--port", "4000"], env)).toBe(4000);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("포트 4000는 PORT_COLLECTORS에 없어");
    } finally {
      warn.mockRestore();
    }
  });

  test("--port도 PORT_COLLECTORS도 없으면 예외", () => {
    expect(() => collectorPort(["collector"], {})).toThrow("--port도 PORT_COLLECTORS도 없습니다");
  });

  test("--port 값이 없거나 잘못되면 예외", () => {
    for (const argv of [["collector", "--port"], ["collector", "--port", "abc"], ["collector", "--port", "0"], ["collector", "--port", "70000"], ["collector", "--port", "-1"]]) {
      expect(() => collectorPort(argv, env)).toThrow("--port 값이 올바르지 않습니다");
    }
  });
});
