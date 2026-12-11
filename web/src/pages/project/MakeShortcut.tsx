import { inSafari, onIphoneOrIpad } from '../../iphone.ts'

// Opens the steps for putting the hob on an iPhone's home screen, in Safari, which is where they work.
export function MakeShortcut({ appUrl }: { appUrl: string }) {
  if (!onIphoneOrIpad()) return null
  return (
    <a
      href={inSafari(new URL('/_hobwork/add', appUrl))}
      className="inline-flex min-h-10 items-center rounded-md border border-border px-4 text-[0.95rem] font-semibold text-fg hover:bg-surface"
    >
      Make shortcut
    </a>
  )
}
