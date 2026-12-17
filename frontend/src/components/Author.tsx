import { shownHandle, useProfile } from "../bluesky/profiles";

/**
 * 작성자 표시: [사용자 이름 · @핸들]. 이름이 없으면 핸들만, 프로필을 못 찾으면 DID.
 * 받는 동안에는 DID를 흐리게 보여 준다. title에는 늘 DID 전체.
 */
export function Author({ did, avatar = true }: { did: string; avatar?: boolean }) {
  const profile = useProfile(did);
  if (!profile) {
    return (
      <span title={did} className={`truncate font-mono text-[12px] ${profile === undefined ? "text-mist" : "text-ink-2"}`}>
        {did}
      </span>
    );
  }
  const handle = shownHandle(profile);
  const name = profile.displayName;
  return (
    <span title={did} className="flex min-w-0 items-center gap-2">
      {avatar &&
        (profile.avatar ? (
          <img src={profile.avatar} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-6 w-6 shrink-0 rounded-full bg-quiet-soft object-cover" />
        ) : (
          <span aria-hidden className="h-6 w-6 shrink-0 rounded-full bg-quiet-soft" />
        ))}
      <span className="truncate">
        {name && <span className="font-semibold text-ink">{name}</span>}
        {name && <span className="text-mist"> </span>}
        <span className="text-mist">{handle ?? did}</span>
      </span>
    </span>
  );
}
