import { useNavigation } from "nitro-ui-navigation";
import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * While `guarded`, going back waits for `mayLeave` to agree. The returned function leaves without
 * asking, for a screen that closes itself.
 */
export function useLeaveGuard(guarded: boolean, mayLeave: () => Promise<boolean>) {
  const navigation = useNavigation();
  const ask = useRef(mayLeave);
  const done = useRef(false);
  useLayoutEffect(() => {
    ask.current = mayLeave;
  });
  useEffect(() => {
    if (!guarded) return;
    return navigation.addListener("beforeRemove", (event) => {
      if (done.current) return;
      event.preventDefault();
      void ask.current().then((agreed) => {
        if (agreed) navigation.dispatch(event.data.action);
      });
    });
  }, [navigation, guarded]);
  return (leave: () => void) => {
    done.current = true;
    leave();
  };
}
