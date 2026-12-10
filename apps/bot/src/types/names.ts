interface ProfileField {
  label: string;
  value: string;
}

export interface UserProfile {
  /** Their largest profile picture (a public Slack CDN URL). */
  avatarUrl?: string;
  displayName?: string;
  fields?: ProfileField[];
  pronouns?: string;
  realName?: string;
  status?: string;
  title?: string;
}
