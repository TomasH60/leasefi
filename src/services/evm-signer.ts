import { createPublicClient, createWalletClient, defineChain, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export async function createEvmSigner(rpcUrl: string, privateKey: string) {
  const account = privateKeyToAccount(normalizeEvmPrivateKey(privateKey));
  const transport = http(rpcUrl);
  const publicClient = createPublicClient({ transport });
  const chainId = await publicClient.getChainId();
  const chain = defineChain({
    id: chainId,
    name: `EVM ${chainId}`,
    nativeCurrency: { decimals: 18, name: 'Native token', symbol: 'ETH' },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const signer = createWalletClient({ account, chain, transport });
  return { publicClient, address: account.address, chainId: chainId.toString(), signer };
}

export function normalizeEvmPrivateKey(privateKey: string): Hex {
  const trimmed = privateKey.trim();
  const normalized = trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`;
  if (!/^0x[\da-fA-F]{64}$/.test(normalized)) {
    throw new Error(
      'COP_EVM_PRIVATE_KEY must contain exactly 64 hexadecimal characters, optionally prefixed with 0x.',
    );
  }
  return normalized as Hex;
}
