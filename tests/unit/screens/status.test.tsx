// The status view (ui-port.md §2.7, §5.10, D34): the review's compact look, so it fits without scrolling — compact rows
// and steps, the secondary actions two to a row — and one button look: the explorer links are real links in the
// secondary 48 px look of "Refresh status" and "Done"; only "Continue in background", "Try again" and "Claim" are primary.
import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {act, cleanup, fireEvent, render, screen, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {DEFAULT_RUNTIME_CONFIG, PortsProvider, setRuntimeConfig} from "../../../src/config";
import type {SwapRecord} from "../../../src/contracts/activity";
import type {AppPorts} from "../../../src/contracts/ports";
import type {WalletsApi} from "../../../src/contracts/wallets";
import {newRecord} from "../../../src/activity";
import {txUrl} from "../../../src/catalog";
import {DEMO_EVM_ADDRESS, demoPorts} from "../../../src/mocks";
import {StatusView, activeDetail} from "../../../src/screens/activity/StatusView";
import {ActivityDrawer} from "../../../src/screens/activity/ActivityDrawer";

const SRC = `0x${"a1".repeat(32)}`;
const DEST = `0x${"b2".repeat(32)}`;
const ID = `awk1.relay.demo.${SRC}`;

const record = (over: Partial<SwapRecord> = {}): SwapRecord => ({
  ...newRecord({
    id: ID,
    accountId: `evm:${DEMO_EVM_ADDRESS}`,
    provider: "relay",
    from: {caip2: "eip155:42161", chain: "arbitrum", symbol: "ETH", decimals: 18, key: "arbitrum:native"},
    to: {caip2: "eip155:1", chain: "ethereum", symbol: "ETH", decimals: 18, key: "ethereum:native"},
    amountIn: 10n ** 16n,
    expectedOut: 9_957_000_000_000_000n,
    minOut: 9_800_000_000_000_000n,
    recipient: DEMO_EVM_ADDRESS,
    hash: SRC,
  }),
  ...over,
});

const wallets: WalletsApi = {evm: null, solana: null, tron: null, ton: null, near: null, owners: {}, options: [], connecting: null, pairingUri: null, error: null, connect: vi.fn(), disconnect: vi.fn()};

function renderStatus(r: SwapRecord, w: WalletsApi = wallets) {
  const ports: AppPorts = {...demoPorts, activity: {...demoPorts.activity, useSwap: () => r}};
  const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
  render(
    <QueryClientProvider client={client}>
      <PortsProvider ports={ports}>
        <StatusView id={r.id} wallets={w} onClose={vi.fn()} onTryAgain={vi.fn()} onConnect={vi.fn()} />
      </PortsProvider>
    </QueryClientProvider>,
  );
  return screen.getByTestId("swap-status-view");
}

/** The CSS module class names of an element (hashed `_secondary_abc123` → "secondary"). */
const looks = (el: Element) => [...el.classList].map((c) => c.replace(/^_/, "").replace(/_[0-9a-f]+$/, ""));

beforeEach(() => setRuntimeConfig(DEFAULT_RUNTIME_CONFIG));
afterEach(cleanup);

/** The test ids of an element's children, in order (the secondary actions' grid: two to a row, the last of an odd count spans it). */
const order = (el: Element) => [...el.children].map((c) => c.getAttribute("data-testid"));

describe("the status view's look (D34)", () => {
  it("the review's compact card: one line per row, the networks and the floor dim beside the amounts; every fact stays", () => {
    const view = renderStatus(record({status: "completed", destHash: DEST}));
    const card = view.querySelector("dl")!;
    expect(looks(card)).toContain("compact");
    expect(within(view).getByTestId("swap-status-paid").textContent).toBe("0.01 ETH");
    expect(within(card).getByText("on Arbitrum")).toBeTruthy();
    expect(within(view).getByTestId("swap-status-receive").textContent).toBe("≈ 0.01 ETH");
    expect(within(card).getByText("≥ 0.0098 on Ethereum")).toBeTruthy();
    for (const k of ["Paid", "Receive", "Route", "To", "Source tx", "Delivery tx"]) expect(within(card).getByText(k)).toBeTruthy();
    expect(within(card).getByText("Relay")).toBeTruthy();
    expect(within(card).getByText("0x709979…dc79C8")).toBeTruthy();
    expect(within(card).getByText("0xa1a1a1…a1a1a1")).toBeTruthy();
    expect(within(card).getByText("0xb2b2b2…b2b2b2")).toBeTruthy();
    expect(looks(within(view).getByTestId("swap-steps"))).toContain("compact");
  });
});

describe("an imported token in the status view (D39)", () => {
  it("tags the imported side and shows its contract, so a copy named USDC never reads as the listed USDC", () => {
    const FAKE = "0x1111111111111111111111111111111111111111";
    const view = renderStatus(record({status: "completed", toSymbol: "USDC", toDecimals: 6, expectedOut: "5000000", minOut: "4900000", toImportedContract: FAKE}));
    const card = view.querySelector("dl")!;
    const receive = within(view).getByTestId("swap-status-receive").closest("div")!;
    expect(receive.textContent).toContain("Imported");
    expect(receive.textContent).toContain("Contract 0x111111…111111");
    const paid = within(view).getByTestId("swap-status-paid").closest("div")!;
    expect(paid.textContent).not.toContain("Imported");
    expect(within(card).getAllByText("Imported")).toHaveLength(1);
  });

  it("tags an activity row with an imported side, in its label too; a listed pair's row has no tag", () => {
    const FAKE = "0x1111111111111111111111111111111111111111";
    const fake = record({status: "completed", toSymbol: "USDC", toImportedContract: FAKE, updatedAt: Date.now()});
    const listed = record({id: "awk1.relay.listed", status: "completed", updatedAt: Date.now()});
    const item = (r: SwapRecord) => ({record: r, view: {label: "Completed", tone: "ok" as const, detail: ""}, urgency: "done" as const, fromChainName: "Arbitrum", toChainName: "Ethereum"});
    const ports: AppPorts = {...demoPorts, activity: {...demoPorts.activity, useActivity: () => ({items: [item(fake), item(listed)], badge: null, visibleCount: 2, loaded: true})}};
    render(
      <QueryClientProvider client={new QueryClient()}>
        <PortsProvider ports={ports}>
          <ActivityDrawer open statusId={null} wallets={wallets} onOpenStatus={vi.fn()} onBack={vi.fn()} onClose={vi.fn()} onTryAgain={vi.fn()} onConnect={vi.fn()} />
        </PortsProvider>
      </QueryClientProvider>,
    );
    const row = screen.getByTestId(`swap-activity-${ID}`);
    expect(row.textContent).toContain("Imported");
    expect(row.getAttribute("aria-label")).toBe("ETH to USDC (imported), Completed, Arbitrum → Ethereum");
    const plain = screen.getByTestId("swap-activity-awk1.relay.listed");
    expect(plain.textContent).not.toContain("Imported");
    expect(plain.getAttribute("aria-label")).toBe("ETH to ETH, Completed, Arbitrum → Ethereum");
  });
});

describe("the status view's actions (D34)", () => {
  it("delivered: both explorer links side by side in the secondary 48 px look of Done, as real new-tab links; Done under them", () => {
    const view = renderStatus(record({status: "completed", destHash: DEST}));
    const source = within(view).getByTestId("swap-explorer-source");
    const dest = within(view).getByTestId("swap-explorer-dest");
    for (const [link, href, name] of [
      [source, txUrl("eip155:42161", SRC), "Source tx on the explorer"],
      [dest, txUrl("eip155:1", DEST), "Delivery tx on the explorer"],
    ] as const) {
      expect(link.tagName).toBe("A");
      expect(link.getAttribute("href")).toBe(href);
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
      expect(link.getAttribute("aria-label")).toBe(name);
      expect(looks(link)).toEqual(expect.arrayContaining(["button", "secondary", "h48", "block"]));
    }
    // One grid, two to a row: the links, then Done alone on the last row; the same look as Done.
    expect(looks(source.parentElement!)).toContain("secondary");
    expect(order(source.parentElement!)).toEqual(["swap-explorer-source", "swap-explorer-dest", "swap-done"]);
    expect(looks(within(view).getByTestId("swap-done"))).toEqual(expect.arrayContaining(["button", "secondary", "h48", "block"]));
  });

  it("sent, still submitting: the source link alone (full width) under the primary 'Continue in background'; no Done", () => {
    const view = renderStatus(record({status: "submitting", stage: "broadcast"}));
    expect(looks(within(view).getByTestId("swap-background"))).toContain("primary");
    const source = within(view).getByTestId("swap-explorer-source");
    expect(order(source.parentElement!)).toEqual(["swap-explorer-source"]);
    expect(within(view).queryByTestId("swap-explorer-dest")).toBeNull();
    expect(within(view).queryByTestId("swap-refresh-status")).toBeNull();
    expect(within(view).queryByTestId("swap-done")).toBeNull();
  });

  it("on its way: Refresh status beside the source link, Done under them, all in the secondary look; a claim's link names the claim", () => {
    let view = renderStatus(record({status: "pending"}));
    for (const id of ["swap-refresh-status", "swap-explorer-source", "swap-done"]) expect(looks(within(view).getByTestId(id))).toEqual(expect.arrayContaining(["secondary", "h48"]));
    expect(within(view).getByTestId("swap-refresh-status").textContent).toBe("Refresh status");
    expect(order(within(view).getByTestId("swap-done").parentElement!)).toEqual(["swap-refresh-status", "swap-explorer-source", "swap-done"]);
    cleanup();
    // Both transactions while still on its way: the links share a row, Refresh goes beside Done.
    view = renderStatus(record({status: "pending", claimHash: DEST, trackId: `${ID}.${DEST}`}));
    expect(within(view).getByTestId("swap-explorer-dest").textContent).toBe("Claim tx");
    expect(within(view).getByTestId("swap-explorer-dest").getAttribute("aria-label")).toBe("Claim tx on the explorer");
    expect(order(within(view).getByTestId("swap-done").parentElement!)).toEqual(["swap-explorer-source", "swap-explorer-dest", "swap-refresh-status", "swap-done"]);
    cleanup();
    // No transaction to link yet: Refresh beside Done.
    view = renderStatus({...record({status: "pending"}), sourceHash: undefined});
    expect(order(within(view).getByTestId("swap-done").parentElement!)).toEqual(["swap-refresh-status", "swap-done"]);
  });

  it("a claim to make and a swap that stopped: their own action is primary and full width, the rest secondary", () => {
    const evm = {family: "evm", address: DEMO_EVM_ADDRESS, chainId: 1, walletName: "MetaMask", transport: "injected"} as const;
    let view = renderStatus(record({status: "action-required"}), {...wallets, evm});
    const claim = within(view).getByTestId("swap-claim");
    expect(looks(claim)).toEqual(expect.arrayContaining(["primary", "block"]));
    expect(claim.textContent).toBe("Claim on Ethereum");
    expect(order(within(view).getByTestId("swap-done").parentElement!)).toEqual(["swap-refresh-status", "swap-explorer-source", "swap-done"]);
    for (const id of ["swap-refresh-status", "swap-explorer-source", "swap-done"]) expect(looks(within(view).getByTestId(id))).toContain("secondary");
    cleanup();
    view = renderStatus({...record({status: "not-sent", error: "You declined in your wallet — nothing was sent."}), sourceHash: undefined});
    expect(looks(within(view).getByTestId("swap-try-again"))).toEqual(expect.arrayContaining(["primary", "block"]));
    expect(within(view).getByTestId("swap-done").textContent).toBe("Close");
    expect(order(within(view).getByTestId("swap-done").parentElement!)).toEqual(["swap-done"]);
    expect(looks(within(view).getByTestId("swap-done"))).toEqual(expect.arrayContaining(["secondary", "h48"]));
    expect(within(view).queryByTestId("swap-explorer-source")).toBeNull();
  });
});

describe("the status view while the wallet holds a 0x permit (D38)", () => {
  it("the Permit2 step is the active one, read as a signature that sends nothing; Approve and the confirmation wait", () => {
    const r = record({id: "local.9", localId: "local.9", provider: "zeroex", status: "submitting", stage: "permit", permit: true, approvals: 1, sourceHash: undefined});
    expect(activeDetail(r)).toBe("Waiting for your wallet — a signature, nothing is sent");
    const view = renderStatus(r);
    expect(within(view).getByTestId("swap-step-permit-active").textContent).toContain("Sign the Permit2 transfer");
    expect(within(view).getByTestId("swap-step-approve-todo")).toBeTruthy();
    expect(within(view).getByTestId("swap-step-confirm-todo")).toBeTruthy();
    expect(within(view).getByText("Signing the Permit2 transfer")).toBeTruthy();
  });
});

describe("a claim into Solana (CCTP, D73)", () => {
  const PAYER = "HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk";
  const PASTED = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const into = () =>
    record({
      id: `awk1.cctp.x.${SRC}`,
      provider: "cctp",
      status: "action-required",
      toChain: "solana:mainnet",
      toSlug: "solana",
      toSymbol: "USDC",
      toDecimals: 6,
      // Sent to a pasted address: the connected Solana wallet is neither the payer nor the recipient.
      recipient: PASTED,
    });

  it("any connected Solana wallet may pay it: previewed for that wallet, the rent named before it signs", async () => {
    const previewClaim = vi.fn(async () => ({chain: "solana:mainnet", kind: "serialized" as const, serializedTx: "AA=="}));
    const solana = {family: "solana", address: PAYER, walletName: "Phantom"} as const;
    const ports: AppPorts = {...demoPorts, activity: {...demoPorts.activity, useSwap: () => into()}, execute: {...demoPorts.execute, previewClaim}};
    const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
    render(
      <QueryClientProvider client={client}>
        <PortsProvider ports={ports}>
          <StatusView id={into().id} wallets={{...wallets, solana}} onClose={vi.fn()} onTryAgain={vi.fn()} onConnect={vi.fn()} />
        </PortsProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("swap-status-detail").textContent).toMatch(/up to 0\.003 SOL of account rent/);
    await act(async () => {
      fireEvent.click(screen.getByTestId("swap-claim"));
    });
    expect(previewClaim).toHaveBeenCalledWith(`awk1.cctp.x.${SRC}`, PAYER);
    expect(screen.getByTestId("swap-claim-confirm").textContent).toMatch(/mints your USDC to 9WzDXwBb…YtAWWM, paid by HAgk14Jp…3DKpqk: the network fee, plus up to 0\.003 SOL of rent/);
  });

  it("without a Solana wallet: asks to connect one, saying it pays", () => {
    const view = renderStatus(into());
    expect(within(view).queryByTestId("swap-claim")).toBeNull();
    expect(view.textContent).toMatch(/Connect a Solana wallet to claim it — it pays the network fee and up to 0\.003 SOL of rent\./);
  });
});

describe("a CCTP claim on EVM: any wallet there may pay it (D73)", () => {
  const PASTED = "0x3333333333333333333333333333333333333333";
  const fromSolana = () =>
    record({
      id: `awk1.cctp.y.${"5".repeat(87)}`,
      accountId: "solana:HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk",
      provider: "cctp",
      status: "action-required",
      fromChain: "solana:mainnet",
      fromSlug: "solana",
      fromSymbol: "USDC",
      toChain: "eip155:8453",
      toSlug: "base",
      toSymbol: "USDC",
      toDecimals: 6,
      recipient: PASTED,
    });

  it("Solana → a pasted Base address: the connected EVM wallet claims, the confirm naming who pays and who receives", async () => {
    const previewClaim = vi.fn(async () => ({chain: "eip155:8453", kind: "call" as const, to: "0x81D40F21F12A8F0E3252Bccb954D722d4c464B64", data: "0x57ecfd28", value: 0n}));
    const evm = {family: "evm", address: DEMO_EVM_ADDRESS, chainId: 8453, walletName: "MetaMask", transport: "injected"} as const;
    const ports: AppPorts = {...demoPorts, activity: {...demoPorts.activity, useSwap: () => fromSolana()}, execute: {...demoPorts.execute, previewClaim}};
    const client = new QueryClient({defaultOptions: {queries: {retry: false}}});
    render(
      <QueryClientProvider client={client}>
        <PortsProvider ports={ports}>
          <StatusView id={fromSolana().id} wallets={{...wallets, evm}} onClose={vi.fn()} onTryAgain={vi.fn()} onConnect={vi.fn()} />
        </PortsProvider>
      </QueryClientProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByTestId("swap-claim"));
    });
    // An EVM claim is built for nobody in particular: no claimer is passed.
    expect(previewClaim).toHaveBeenCalledWith(`awk1.cctp.y.${"5".repeat(87)}`, undefined);
    expect(screen.getByTestId("swap-claim-confirm").textContent).toMatch(/to mint your USDC to 0x333333…333333, paid by 0x709979…dc79C8: the network fee in ETH\./);
  });

  it("without an EVM wallet: asks for any one, naming where the USDC goes", () => {
    const view = renderStatus(fromSolana());
    expect(within(view).queryByTestId("swap-claim")).toBeNull();
    expect(view.textContent).toMatch(/Connect a wallet on Base to claim it — any one can pay the network fee; the USDC goes to 0x333333…333333\./);
  });

  it("another two-phase venue keeps the old rule: only the wallet that made the swap or receives it", () => {
    const evm = {family: "evm", address: "0x4444444444444444444444444444444444444444", chainId: 1, walletName: "MetaMask", transport: "injected"} as const;
    const view = renderStatus(record({status: "action-required"}), {...wallets, evm});
    expect(within(view).queryByTestId("swap-claim")).toBeNull();
    expect(view.textContent).toMatch(/Connect the wallet that made this swap to claim it\./);
  });
});
