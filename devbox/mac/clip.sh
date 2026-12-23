#!/bin/zsh
# Answers the dev machine's clipboard requests; launchd starts one per connection. First line: types, png, text, copy.
read -r what
case $what in
  types|png) exec /usr/bin/osascript -l JavaScript - $what 2>/dev/null <<'J'
ObjC.import('AppKit')
function run(argv) {
  const pb = $.NSPasteboard.generalPasteboard, out = $.NSFileHandle.fileHandleWithStandardOutput
  const has = (t) => pb.availableTypeFromArray($([t])).js !== undefined
  if (argv[0] === 'types') {
    const s = (has('public.png') || has('public.tiff') ? 'image/png\n' : '') + (has('public.utf8-plain-text') ? 'text/plain\nUTF8_STRING\n' : '')
    out.writeData($(s).dataUsingEncoding($.NSUTF8StringEncoding)); return
  }
  let d = has('public.png') ? pb.dataForType('public.png') : null
  if (!d && has('public.tiff')) d = $.NSBitmapImageRep.imageRepWithData(pb.dataForType('public.tiff')).representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({}))
  if (d) out.writeData(d)
}
J
  ;;
  text) LC_CTYPE=UTF-8 exec pbpaste ;;
  copy) LC_CTYPE=UTF-8 exec pbcopy ;;
esac
