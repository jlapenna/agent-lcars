import { randomUUID } from 'node:crypto';

export interface HookNotice {
  receipt: string;
  text: string;
}

interface Offer {
  address: string | undefined;
  take(): HookNotice | undefined;
  confirm(receipt: string): boolean;
}

type Result = 'delivered' | 'waiting' | 'unconfirmed';

/** One serialized offer per session. A tool hook claims it once and confirms
 * only after writing its JSON output. No hook or receipt survives a restart:
 * an unconfirmed Pub/Sub message remains retryable. */
export class HookNotices {
  private readonly offers = new Map<string, Offer>();

  offer(
    sessionId: string,
    address: string | undefined,
    render: () => string | undefined,
    waitMs: number,
  ): Promise<Result> {
    return new Promise((resolve) => {
      let claimed: string | undefined;
      const finish = (result: Result) => {
        clearTimeout(timer);
        this.offers.delete(sessionId);
        resolve(result);
      };
      let timer = setTimeout(() => finish('waiting'), waitMs);
      this.offers.set(sessionId, {
        address,
        take: () => {
          if (claimed) return undefined;
          const text = render();
          if (text === undefined) {
            finish('waiting');
            return undefined;
          }
          claimed = randomUUID();
          clearTimeout(timer);
          timer = setTimeout(() => finish('unconfirmed'), 5_000);
          return { receipt: claimed, text };
        },
        confirm: (receipt) => {
          if (receipt !== claimed) return false;
          finish('delivered');
          return true;
        },
      });
    });
  }

  take(sessionId: string, address: string | undefined): HookNotice | undefined {
    const offer = this.offers.get(sessionId);
    return offer && (offer.address === undefined || offer.address === address)
      ? offer.take()
      : undefined;
  }

  confirm(
    sessionId: string,
    address: string | undefined,
    receipt: string,
  ): boolean {
    const offer = this.offers.get(sessionId);
    return (
      !!offer &&
      (offer.address === undefined || offer.address === address) &&
      offer.confirm(receipt)
    );
  }
}
