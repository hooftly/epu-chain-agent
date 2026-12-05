import { type Policy, type PolicyAdditions, sameAddress } from "@epu-chain/shared";

/** Whether an action's allowlist violations would need anything added to the Policy. */
export function needsAdditions(a: PolicyAdditions | undefined): a is PolicyAdditions {
  return !!a && a.chains.length + a.contracts.length + a.tokens.length + a.recipients.length > 0;
}

/**
 * `policy` with `additions` listed for the chain `profileId`: the chains, contracts, tokens, and
 * the recipients as Address Book entries named `recipientLabel`. A Loosening Change. Throws when
 * a recipient is added without a label.
 */
export function withAdditions(
  policy: Policy,
  profileId: string,
  additions: PolicyAdditions,
  recipientLabel?: string,
): Policy {
  const merge = <T extends string>(list: readonly T[], add: readonly T[]) => {
    const out = [...list];
    for (const x of add) if (!out.some((y) => sameAddress(x, y))) out.push(x);
    return out;
  };
  const label = recipientLabel?.trim();
  if (additions.recipients.length && !label)
    throw new Error("a recipient added to the Address Book needs a name");
  return {
    ...policy,
    allowedChains: [
      ...policy.allowedChains,
      ...additions.chains.filter((c) => !policy.allowedChains.includes(c)),
    ],
    allowedContracts: {
      ...policy.allowedContracts,
      [profileId]: merge(policy.allowedContracts[profileId] ?? [], additions.contracts),
    },
    allowedTokens: {
      ...policy.allowedTokens,
      [profileId]: merge(policy.allowedTokens[profileId] ?? [], additions.tokens),
    },
    recipients: [
      ...policy.recipients,
      ...additions.recipients
        .filter((r) => !policy.recipients.some((e) => sameAddress(e.address, r)))
        .map((address) => ({ address, label: label as string })),
    ],
  };
}
