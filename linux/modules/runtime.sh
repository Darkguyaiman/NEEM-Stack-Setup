# Shared persistent-process and notification runtime. Legacy setup stays native.
neem_runtime() {
  if ((DRY_RUN)); then info 'Would run the Neem persistent-process runtime.'; return; fi
  command -v node >/dev/null 2>&1 || { warn 'Install Node.js 22.18 or newer to use persistent processes and alerts.'; return 1; }
  node "$SCRIPT_DIR/runtime/cli.mjs" "$@"
}

read_neem_menu_key() {
  local key rest
  NEEM_MENU_KEY=''
  IFS= read -rsn1 key < /dev/tty || return 1
  if [[ "$key" == $'\e' ]]; then
    rest=''; IFS= read -rsn2 -t 0.1 rest < /dev/tty || true
    case "$rest" in
      '[A'|'OA') NEEM_MENU_KEY=up ;;
      '[B'|'OB') NEEM_MENU_KEY=down ;;
      '') NEEM_MENU_KEY=back ;;
    esac
  elif [[ -z "$key" || "$key" == $'\r' ]]; then NEEM_MENU_KEY=select
  fi
}

select_neem_runtime_action() {
  local title=$1 selected=$2 cursor=0 index first_render=1
  shift 2
  local -a ids=() labels=() hints=()
  while (($#)); do ids+=("$1"); labels+=("$2"); hints+=("$3"); shift 3; done
  for index in "${!ids[@]}"; do [[ "${ids[index]}" != "$selected" ]] || cursor=$index; done
  NEEM_RUNTIME_ACTION=return
  clear 2>/dev/null || true
  show_brand
  rule "$title"
  printf '%s  Up/Down move | Enter select | Esc return%s\n\n' "$MUTED" "$RESET"
  while true; do
    if ((first_render)); then first_render=0; else printf '\033[%dA' "$((${#labels[@]} + 1))"; fi
    for index in "${!labels[@]}"; do
      if ((index == cursor)); then
        printf '\033[2K\r%s  > %-40s%s\n' "$SELECTED" "${labels[index]}" "$RESET"
      elif [[ "${ids[index]}" == return ]]; then
        printf '\033[2K\r%s    %-40s%s\n' "$MUTED" "${labels[index]}" "$RESET"
      else
        printf '\033[2K\r%s    %-40s%s\n' "$CREAM" "${labels[index]}" "$RESET"
      fi
    done
    printf '\033[2K\r%s      %-68s%s\n' "$PAPER" "${hints[cursor]}" "$RESET"
    read_neem_menu_key || return 1
    case "$NEEM_MENU_KEY" in
      up) cursor=$(((cursor - 1 + ${#ids[@]}) % ${#ids[@]})) ;;
      down) cursor=$(((cursor + 1) % ${#ids[@]})) ;;
      select) NEEM_RUNTIME_ACTION=${ids[cursor]}; return ;;
      back) return ;;
    esac
  done
}

persistent_process_guide() {
  local action=list name
  while true; do
    select_neem_runtime_action 'PERSISTENT PROCESSES' "$action" \
      list 'List saved apps' 'See saved settings, live status and recent restore errors.' \
      add 'Save a PM2 app' 'Keep a copy of its launch settings for automatic recovery.' \
      pause 'Pause an app' 'Stop the app and keep it stopped until you resume it.' \
      resume 'Resume an app' 'Clear its pause or crash limit and restore it.' \
      restore 'Restore saved apps' 'Recover enabled apps that are missing or stopped.' \
      install 'Install boot service' 'Start Neem automatically using this OS account.' \
      status 'Boot service status' 'Check whether automatic startup is registered.' \
      drift 'Compare live and saved config' 'Show changed settings with secret values hidden.' \
      return 'Return to main menu' 'Leave persistent process management.' || return 0
    action=$NEEM_RUNTIME_ACTION
    [[ "$action" != return ]] || return 0
    clear 2>/dev/null || true
    show_brand
    printf '\n'
    case "$action" in
      add|pause|resume|drift)
        rule 'CHOOSE APP'
        if [[ "$action" == add ]]; then
          read -r -p 'PM2 app name or id (Enter to go back): ' name || return 0
        else read -r -p 'Saved app name (Enter to go back): ' name || return 0
        fi
        [[ -n "$name" ]] || continue
        neem_runtime persist "$action" "$name" || true ;;
      list) neem_runtime persist list || true ;;
      restore) neem_runtime persist restore-all || true ;;
      install|status) neem_runtime service "$action" || true ;;
    esac
    pause 'Press Enter to return to Persistent processes... '
  done
}

telegram_alert_guide() {
  local action=status
  while true; do
    select_neem_runtime_action 'TELEGRAM ALERTS' "$action" \
      status 'Alert status' 'Check delivery settings and queued notifications.' \
      setup 'Set up alerts' 'Connect your bot and choose the chats allowed to receive alerts.' \
      test 'Send a test alert' 'Send a test message to your saved chats.' \
      enable 'Enable alerts' 'Resume notifications for the events you selected.' \
      disable 'Disable alerts' 'Stop notifications and clear pending messages.' \
      rotate-token 'Replace bot token' 'Validate a new token before replacing the saved credential.' \
      remove 'Remove Telegram settings' 'Delete the saved credential, rules and pending messages.' \
      return 'Return to main menu' 'Leave Telegram alert settings.' || return 0
    action=$NEEM_RUNTIME_ACTION
    [[ "$action" != return ]] || return 0
    clear 2>/dev/null || true
    show_brand
    printf '\n'
    neem_runtime notify telegram "$action" || true
    pause 'Press Enter to return to Telegram alerts... '
  done
}
