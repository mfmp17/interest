#!/usr/bin/env bash
# What get.fred.cash answers in countries the command isn't offered in.
echo "The interest command isn't offered in the United Kingdom, Russia, Belarus or North Korea, so nothing was installed." >&2
echo "If you already have a loan, you can manage it at https://interest.fred.cash/position" >&2
exit 1
