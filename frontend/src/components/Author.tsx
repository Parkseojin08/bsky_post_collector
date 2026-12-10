import { shownHandle, useProfile } from "../bluesky/profiles";

/**
 * 작성자 표시: [사용자 이름 · @핸들]. 이름이 없으면 핸들만, 프로필을 못 찾으면 DID.
 * 받는 동안에는 DID를 흐리게 보여 준다. title에는 늘 DID 전체.
 */
export function Author({ did, avatar = true }: { did: string; avatar?: boolean }) {
  const profile = useProfile(did);
  if (!profile) {
    return (
      <span title={did} className={`truncate font-mono text-xs ${profile === undefined ? "text-zinc-400" : ""}`}>
        {did}
      </span>
    );
  }
  const handle = shownHandle(profile);
  const name = profile.displayName;
  return (
    <span title={did} className="flex min-w-0 items-center gap-1.5">
      {avatar && profile.avatar && (
        <img src={profile.avatar} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-5 w-5 shrink-0 rounded-full bg-zinc-200 object-cover" />
      )}
      <span className="truncate">
        {name && <span className="font-medium text-zinc-900">{name}</span>}
        {name && <span className="text-zinc-400"> · </span>}
        <span className="text-zinc-500">{handle ?? did}</span>
      </span>
    </span>
  );
}
