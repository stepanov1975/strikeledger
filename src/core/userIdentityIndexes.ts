export const formNonceKey = (nonce: string): string => `form_nonce:${nonce}`;

export const viewContextKey = (token: string): string =>
  `view_context:${token}`;

export const userFormNonceIndexKey = (userKey: string): string =>
  `user:${userKey}:form_nonces`;

export const userViewContextIndexKey = (userKey: string): string =>
  `user:${userKey}:view_contexts`;

export const trackedUsersKey = (): string => 'users:tracked';

export const confirmedAccountDeletionKey = (userId: string): string =>
  `account_deletion_confirmed:${userId}`;

export const accountDeletionNoticeOffsetKey = (userId: string): string =>
  `account_deletion_notice_offset:${userId}`;
