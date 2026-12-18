import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * 오류 경계: 화면을 그리다가(또는 effect에서) 예외가 나면 React는 앱 전체를 내려 빈 바탕만 남긴다.
 * 그 대신 무엇이 실패했는지와 '다시 불러오기' 버튼을 보여 준다. 원인을 알 수 있게 오류 문구와 위치를 화면과 콘솔에 남긴다.
 * 이벤트 처리기와 비동기 코드(fetch 등)의 예외는 React가 넘기지 않으므로 여기에 오지 않는다.
 */
interface State {
  error: Error | null;
  componentStack: string | null;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null, componentStack: null };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    console.error("[ErrorBoundary] 화면을 그리다 오류:", error, info.componentStack);
    this.setState({ componentStack: info.componentStack ?? null });
  }

  render() {
    const { error, componentStack } = this.state;
    if (!error) return this.props.children;
    const detail = [error.stack ?? `${error.name}: ${error.message}`, componentStack ? `\n컴포넌트 위치:${componentStack}` : ""].join("");
    return (
      <div className="min-h-screen bg-canvas px-4 py-10 font-sans text-ink sm:px-10">
        <div className="mx-auto max-w-2xl space-y-5">
          <h1 className="font-serif text-[26px] leading-tight font-semibold">화면을 그리다 오류가 났습니다</h1>
          <p className="text-[15px] leading-relaxed text-ink-2">
            다시 불러오면 대부분 돌아옵니다. 같은 일이 되풀이되면 아래 오류 내용을 복사해 알려 주세요. 수집기와 저장된 글에는 영향이 없습니다.
          </p>
          <p className="rounded-xl bg-halt-soft px-4 py-2.5 text-[14px] break-words text-halt">
            {error.name}: {error.message}
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => location.reload()} className="btn-primary">
              다시 불러오기
            </button>
            <button type="button" onClick={() => void navigator.clipboard?.writeText(detail)} className="btn-quiet">
              오류 내용 복사
            </button>
          </div>
          <details className="rounded-2xl border border-line-soft bg-surface" open>
            <summary className="cursor-pointer px-5 py-3 text-[14px] text-ink-2">오류 위치</summary>
            <pre className="mx-5 mb-5 max-h-96 overflow-auto rounded-xl bg-canvas p-4 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-ink-2">
              {detail}
            </pre>
          </details>
        </div>
      </div>
    );
  }
}
