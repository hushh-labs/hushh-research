#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# SPDX-FileCopyrightText: 2026 Hushh
# Decode the version-compatible application feature contract.

IFS=',' read -r -a _app_surface_pairs <<< "${_APP_SURFACE_SETTINGS:?missing application surface settings}"
(( ${#_app_surface_pairs[@]} >= 4 && ${#_app_surface_pairs[@]} <= 9 )) || {
  echo "Invalid application surface settings count." >&2
  exit 1
}
_ACCOUNT_GENERATION_ADMISSION_ENABLED=""
_ONE_MAIN_CHAT_LOCATION_ENABLED=""
_PUPPY_ONE_ENABLED=""
_ONE_LIFECYCLE_REMINDERS_ENABLED=""
one_mail_enabled=""
one_calendar_enabled=""
_app_surface_seen="|"
for _pair in "${_app_surface_pairs[@]}"; do
  [[ "${_pair}" == *=* ]] || { echo "Invalid application surface setting." >&2; exit 1; }
  _key="${_pair%%=*}"; _value="${_pair#*=}"
  [[ "${_app_surface_seen}" != *"|${_key}|"* ]] || { echo "Duplicate application surface key." >&2; exit 1; }
  _app_surface_seen+="${_key}|"
  if [[ "${_key}" == "puppy" ]]; then
    case "${_value}" in
      ""|0|1) _PUPPY_ONE_ENABLED="${_value}" ;;
      *) echo "Invalid Puppy release setting." >&2; exit 1 ;;
    esac
    continue
  fi
  if [[ "${_key}" == "connectors" ]]; then
    case "${_value}" in
      "") ;;
      mail=true:calendar=true) one_mail_enabled="true"; one_calendar_enabled="true" ;;
      mail=true:calendar=false) one_mail_enabled="true"; one_calendar_enabled="false" ;;
      mail=false:calendar=true) one_mail_enabled="false"; one_calendar_enabled="true" ;;
      mail=false:calendar=false) one_mail_enabled="false"; one_calendar_enabled="false" ;;
      *) echo "Invalid connector kill-switch setting." >&2; exit 1 ;;
    esac
    continue
  fi
  case "${_value}" in ""|true|false) ;; *) echo "Invalid application surface boolean." >&2; exit 1 ;; esac
  case "${_key}" in
    review) _APP_REVIEW_MODE="${_value}" ;;
    wallet) _ONE_WALLET_CARD_ENABLED="${_value}" ;;
    card_access) _WALLET_CARD_ACCESS_ENABLED="${_value}" ;;
    generation_admission) _ACCOUNT_GENERATION_ADMISSION_ENABLED="${_value}" ;;
    chat_location) _ONE_MAIN_CHAT_LOCATION_ENABLED="${_value}" ;;
    lifecycle_reminders) _ONE_LIFECYCLE_REMINDERS_ENABLED="${_value}" ;;
    phone_recovery) validate_phone_recovery_boolean "${_value}"; _AUTH_PHONE_RECOVERY_ENABLED="${_value}" ;;
    *) echo "Unknown application surface key." >&2; exit 1 ;;
  esac
done
for _required in review wallet card_access phone_recovery; do
  [[ "${_app_surface_seen}" == *"|${_required}|"* ]] || {
    echo "Missing required application surface key." >&2; exit 1;
  }
done
