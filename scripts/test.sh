#!/bin/sh
# The full test suite, in two parts that both run even when one fails.
# On Linux the browser part gets its own network namespace: when any container on the machine starts
# or stops, Chromium drops its open requests with ERR_NETWORK_CHANGED, localhost ones too. The rest
# stays outside, because root's folders have no owner in there and the socket tests refuse them.
# With only loopback Chromium reports itself offline, so the namespace gets a dummy interface too.
set -u
browser='@t3tools/web (browser)*'
own_network='unshare --user --map-current-user --keep-caps --net'
network_up='ip link set lo up && ip link add online type dummy && ip address add 192.0.2.1/24 dev online && ip link set online up'
$own_network sh -c "$network_up" 2>/dev/null || own_network=

status=0
vp test run --maxWorkers=50% --project "!$browser" "$@" || status=$?
set -- vp test run --maxWorkers=50% --project "$browser" "$@"
if [ -n "$own_network" ]; then
  # Without setpriv the tests could read files they made unreadable.
  set -- $own_network sh -c "$network_up"' && exec setpriv --inh-caps=-all --ambient-caps=-all "$@"' sh "$@"
fi
"$@" || status=$?
exit $status
