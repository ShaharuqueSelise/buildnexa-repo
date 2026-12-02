// Types for trades.js (the shared trade categories), so the screens can import it.
export type TradeCategory = { code: string; name: string; colour: string; isActive: boolean };
export declare const DEFAULT_TRADES: readonly TradeCategory[];
export declare const TRADE_CODE: RegExp;
export declare const TRADE_COLOUR: RegExp;
export declare const TRADE_NAME_MAX: number;
export declare const MAX_TRADES: number;
export declare function tradesOf(settings: { trades?: Partial<TradeCategory>[] | null } | null | undefined): TradeCategory[];
export declare function activeTrades(trades: readonly TradeCategory[]): TradeCategory[];
export declare function tradeOf(trades: readonly TradeCategory[], value: string | null | undefined): TradeCategory | undefined;
export declare function tradeCodeOf(trades: readonly TradeCategory[], value: string | null | undefined): string;
