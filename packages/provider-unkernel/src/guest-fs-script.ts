/**
 * Persistent busybox shell RPC loop executing `providers-contract` filesystem syscalls directly inside the Unkernel guest.
 */
export const GUEST_FS_SCRIPT = `
__reply() {
  printf '__UNK_RES__ %s %s %s\\n' "$1" "$2" "$3"
}
__b64str() {
  printf '%s' "$1" | base64 | tr -d '\\r\\n'
}
__parent_ok() {
  par=$(dirname "$1")
  if [ ! -e "$par" ] && [ ! -L "$par" ]; then
    __reply "$2" ERR "$(__b64str ENOENT)"
    return 1
  fi
  if [ ! -d "$par" ]; then
    __reply "$2" ERR "$(__b64str ENOTDIR)"
    return 1
  fi
  return 0
}
__chunk_file=""
while IFS= read -r line; do
  set -- $line
  cmd=$1
  case "$cmd" in
    __chunk_begin)
      __chunk_file="/tmp/.unk_wf_$2"
      : > "$__chunk_file"
      __reply "$2" OK ""
      ;;
    __chunk_data)
      if [ -n "$3" ]; then
        printf '%s' "$3" | base64 -d >> "/tmp/.unk_wf_$2"
      fi
      __reply "$2" OK ""
      ;;
    __req)
      seq=$2
      op=$3
      a1=$4
      a2=$5
      a3=$6
      a4=$7
      case "$op" in
        stat)
          p=$(printf '%s' "$a1" | base64 -d)
          if [ "$a2" = "1" ]; then
            out=$(stat -L -c '%F|%s|%f|%i|%h|%u|%g|%X|%Y|%Z' "$p" 2>&1)
          else
            out=$(stat -c '%F|%s|%f|%i|%h|%u|%g|%X|%Y|%Z' "$p" 2>&1)
          fi
          if [ $? -eq 0 ]; then
            __reply "$seq" OK "$(__b64str "$out")"
          else
            __reply "$seq" ERR "$(__b64str "$out")"
          fi
          ;;
        readFile)
          p=$(printf '%s' "$a1" | base64 -d)
          out=$(stat -L "$p" 2>&1 >/dev/null)
          if [ $? -ne 0 ]; then
            __reply "$seq" ERR "$(__b64str "$out")"
          elif [ -d "$p" ]; then
            __reply "$seq" ERR "$(__b64str EISDIR)"
          else
            b64=$(base64 < "$p" 2>&1 | tr -d '\\r\\n')
            if [ $? -eq 0 ]; then
              __reply "$seq" OK "$b64"
            else
              __reply "$seq" ERR "$(__b64str "$b64")"
            fi
          fi
          ;;
        writeFile)
          p=$(printf '%s' "$a1" | base64 -d)
          flag=$a2
          mode_oct=$a3
          tmpf="/tmp/.unk_wf_$seq"
          if ! __parent_ok "$p" "$seq"; then
            rm -f "$tmpf"
            continue
          fi
          if [ "$flag" = "wx" ] && { [ -e "$p" ] || [ -L "$p" ]; }; then
            rm -f "$tmpf"
            __reply "$seq" ERR "$(__b64str EEXIST)"
            continue
          fi
          if [ -d "$p" ]; then
            rm -f "$tmpf"
            __reply "$seq" ERR "$(__b64str EISDIR)"
            continue
          fi
          if [ -L "$p" ]; then
            lerr=$(stat -L "$p" 2>&1 >/dev/null)
            case "$lerr" in
              *"Symbolic link loop"*|*"Not a directory"*)
                rm -f "$tmpf"
                __reply "$seq" ERR "$(__b64str "$lerr")"
                continue
                ;;
            esac
          fi
          existed=0
          if [ -e "$p" ]; then existed=1; fi
          if [ "$flag" = "a" ]; then
            out=$(cat "$tmpf" >> "$p" 2>&1)
          else
            out=$(cat "$tmpf" > "$p" 2>&1)
          fi
          rc=$?
          rm -f "$tmpf"
          if [ $rc -ne 0 ]; then
            __reply "$seq" ERR "$(__b64str "$out")"
            continue
          fi
          if [ "$existed" = "0" ] && [ -n "$mode_oct" ]; then
            chmod "$mode_oct" "$p" 2>/dev/null || true
          fi
          __reply "$seq" OK ""
          ;;
        readdir)
          p=$(printf '%s' "$a1" | base64 -d)
          out=$(stat -L "$p" 2>&1 >/dev/null)
          if [ $? -ne 0 ]; then
            __reply "$seq" ERR "$(__b64str "$out")"
            continue
          fi
          if [ ! -d "$p" ]; then
            __reply "$seq" ERR "$(__b64str ENOTDIR)"
            continue
          fi
          base=\${p%/}
          b64=$(for entry in "$base"/.* "$base"/*; do
            name=\${entry##*/}
            [ "$name" = "." ] || [ "$name" = ".." ] && continue
            [ -e "$entry" ] || [ -L "$entry" ] || continue
            if [ -L "$entry" ]; then t=L
            elif [ -d "$entry" ]; then t=D
            else t=F
            fi
            printf '%s:%s\\n' "$t" "$(__b64str "$name")"
          done | base64 | tr -d '\\r\\n')
          __reply "$seq" OK "$b64"
          ;;
        mkdir)
          p=$(printf '%s' "$a1" | base64 -d)
          rec=$a2
          mode_oct=$a3
          if [ "$rec" != "1" ]; then
            if [ -e "$p" ] || [ -L "$p" ]; then
              __reply "$seq" ERR "$(__b64str EEXIST)"
              continue
            fi
            if ! __parent_ok "$p" "$seq"; then continue; fi
            out=$(mkdir "$p" 2>&1)
            if [ $? -ne 0 ]; then
              __reply "$seq" ERR "$(__b64str "$out")"
              continue
            fi
            if [ -n "$mode_oct" ]; then chmod "$mode_oct" "$p" 2>/dev/null || true; fi
            __reply "$seq" OK ""
            continue
          fi
          if [ -e "$p" ] || [ -L "$p" ]; then
            if [ -d "$p" ]; then
              __reply "$seq" OK ""
            else
              __reply "$seq" ERR "$(__b64str EEXIST)"
            fi
            continue
          fi
          first_missing=""
          probe=""
          old_ifs=$IFS
          IFS='/'
          set -- $p
          IFS=$old_ifs
          bad_ancestor=""
          for seg in "$@"; do
            [ -z "$seg" ] && continue
            probe="$probe/$seg"
            if [ -e "$probe" ] || [ -L "$probe" ]; then
              if [ ! -d "$probe" ]; then
                bad_ancestor="ENOTDIR"
                break
              fi
            elif [ -z "$first_missing" ]; then
              first_missing="$probe"
            fi
          done
          if [ -n "$bad_ancestor" ]; then
            __reply "$seq" ERR "$(__b64str "$bad_ancestor")"
            continue
          fi
          out=$(mkdir -p "$p" 2>&1)
          if [ $? -ne 0 ]; then
            __reply "$seq" ERR "$(__b64str "$out")"
            continue
          fi
          if [ -n "$mode_oct" ] && [ -n "$first_missing" ]; then
            chmod -R "$mode_oct" "$first_missing" 2>/dev/null || true
          fi
          __reply "$seq" OK "$(__b64str "$first_missing")"
          ;;
        rmdir)
          p=$(printf '%s' "$a1" | base64 -d)
          if [ ! -e "$p" ] && [ ! -L "$p" ]; then
            __reply "$seq" ERR "$(__b64str ENOENT)"
            continue
          fi
          if [ -L "$p" ] || [ ! -d "$p" ]; then
            __reply "$seq" ERR "$(__b64str ENOTDIR)"
            continue
          fi
          out=$(rmdir "$p" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK ""; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        unlink)
          p=$(printf '%s' "$a1" | base64 -d)
          if [ ! -e "$p" ] && [ ! -L "$p" ]; then
            __reply "$seq" ERR "$(__b64str ENOENT)"
            continue
          fi
          if [ -d "$p" ] && [ ! -L "$p" ]; then
            __reply "$seq" ERR "$(__b64str EISDIR)"
            continue
          fi
          out=$(unlink "$p" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK ""; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        rm)
          p=$(printf '%s' "$a1" | base64 -d)
          rec=$a2
          force=$a3
          if [ ! -e "$p" ] && [ ! -L "$p" ]; then
            if [ "$force" = "1" ]; then __reply "$seq" OK ""; else __reply "$seq" ERR "$(__b64str ENOENT)"; fi
            continue
          fi
          if [ "$rec" = "1" ]; then
            out=$(rm -rf "$p" 2>&1)
          elif [ -d "$p" ] && [ ! -L "$p" ]; then
            __reply "$seq" ERR "$(__b64str EISDIR)"
            continue
          else
            out=$(unlink "$p" 2>&1)
          fi
          if [ $? -eq 0 ]; then __reply "$seq" OK ""; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        rename)
          from=$(printf '%s' "$a1" | base64 -d)
          to=$(printf '%s' "$a2" | base64 -d)
          if [ ! -e "$from" ] && [ ! -L "$from" ]; then
            __reply "$seq" ERR "$(__b64str ENOENT)"
            continue
          fi
          if ! __parent_ok "$to" "$seq"; then continue; fi
          out=$(mv -T "$from" "$to" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK ""; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        copyFile)
          from=$(printf '%s' "$a1" | base64 -d)
          to=$(printf '%s' "$a2" | base64 -d)
          out=$(stat -L "$from" 2>&1 >/dev/null)
          if [ $? -ne 0 ]; then
            __reply "$seq" ERR "$(__b64str "$out")"
            continue
          fi
          if [ -d "$from" ]; then __reply "$seq" ERR "$(__b64str EISDIR)"; continue; fi
          if ! __parent_ok "$to" "$seq"; then continue; fi
          if [ -d "$to" ]; then __reply "$seq" ERR "$(__b64str EISDIR)"; continue; fi
          out=$(cp -L "$from" "$to" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK ""; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        symlink)
          target=$(printf '%s' "$a1" | base64 -d)
          p=$(printf '%s' "$a2" | base64 -d)
          if [ -e "$p" ] || [ -L "$p" ]; then
            __reply "$seq" ERR "$(__b64str EEXIST)"
            continue
          fi
          if ! __parent_ok "$p" "$seq"; then continue; fi
          out=$(ln -s "$target" "$p" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK ""; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        readlink)
          p=$(printf '%s' "$a1" | base64 -d)
          if [ ! -e "$p" ] && [ ! -L "$p" ]; then __reply "$seq" ERR "$(__b64str ENOENT)"; continue; fi
          if [ ! -L "$p" ]; then __reply "$seq" ERR "$(__b64str EINVAL)"; continue; fi
          out=$(readlink "$p" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK "$(__b64str "$out")"; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        realpath)
          p=$(printf '%s' "$a1" | base64 -d)
          out=$(stat -L "$p" 2>&1 >/dev/null)
          if [ $? -ne 0 ]; then __reply "$seq" ERR "$(__b64str "$out")"; continue; fi
          out=$(readlink -f "$p" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK "$(__b64str "$out")"; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        chmod)
          p=$(printf '%s' "$a1" | base64 -d)
          out=$(stat -L "$p" 2>&1 >/dev/null)
          if [ $? -ne 0 ]; then __reply "$seq" ERR "$(__b64str "$out")"; continue; fi
          out=$(chmod "$a2" "$p" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK ""; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        utimes|lutimes)
          p=$(printf '%s' "$a1" | base64 -d)
          if [ "$op" = "utimes" ]; then
            out=$(stat -L "$p" 2>&1 >/dev/null)
          else
            out=$(stat "$p" 2>&1 >/dev/null)
          fi
          if [ $? -ne 0 ]; then __reply "$seq" ERR "$(__b64str "$out")"; continue; fi
          hflag=""
          if [ "$op" = "lutimes" ]; then hflag="-h"; fi
          out=$(touch $hflag -a -d "@$a2" "$p" 2>&1 && touch $hflag -m -d "@$a3" "$p" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK ""; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        link)
          ex=$(printf '%s' "$a1" | base64 -d)
          p=$(printf '%s' "$a2" | base64 -d)
          out=$(stat "$ex" 2>&1 >/dev/null)
          if [ $? -ne 0 ]; then __reply "$seq" ERR "$(__b64str "$out")"; continue; fi
          if [ -d "$ex" ] && [ ! -L "$ex" ]; then __reply "$seq" ERR "$(__b64str EPERM)"; continue; fi
          if [ -e "$p" ] || [ -L "$p" ]; then __reply "$seq" ERR "$(__b64str EEXIST)"; continue; fi
          if ! __parent_ok "$p" "$seq"; then continue; fi
          out=$(ln "$ex" "$p" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK ""; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        statfs)
          p=$(printf '%s' "$a1" | base64 -d)
          out=$(stat -L "$p" 2>&1 >/dev/null)
          if [ $? -ne 0 ]; then __reply "$seq" ERR "$(__b64str "$out")"; continue; fi
          out=$(stat -f -c '%S|%b|%f|%a|%c|%d' "$p" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK "$(__b64str "$out")"; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        truncate)
          p=$(printf '%s' "$a1" | base64 -d)
          out=$(stat -L "$p" 2>&1 >/dev/null)
          if [ $? -ne 0 ]; then __reply "$seq" ERR "$(__b64str "$out")"; continue; fi
          if [ -d "$p" ]; then __reply "$seq" ERR "$(__b64str EISDIR)"; continue; fi
          out=$(truncate -s "$a2" "$p" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK ""; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        mkdtemp)
          pfx=$(printf '%s' "$a1" | base64 -d)
          if ! __parent_ok "$pfx" "$seq"; then continue; fi
          out=$(mktemp -d "\${pfx}XXXXXX" 2>&1)
          if [ $? -eq 0 ]; then __reply "$seq" OK "$(__b64str "$out")"; else __reply "$seq" ERR "$(__b64str "$out")"; fi
          ;;
        *)
          __reply "$seq" ERR "$(__b64str ENOSYS)"
          ;;
      esac
      ;;
  esac
done
`;
