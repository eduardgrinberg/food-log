// Central database (Supabase). Both values are public by design: what each user can read
// and write is enforced by row-level security in supabase/migrations, not by keeping this
// key secret. While `url` is empty, the account and sync features are hidden and the app
// works on-device only.
export const CLOUD = {
  url: '',
  key: '',
};
