// Public settings for the web app. These are safe to publish: the publishable key only works
// together with the Row Level Security rules in the database (NFR-07). Never put a secret key here.
export const SUPABASE_URL = 'https://xwsyopnrlkojrhkntens.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_hu3t8a9ZXUn5H2W5gOcoBw_C74CkdlS';

// Sign-in methods. Email links are on while the Google sign-in client waits for IT (OQ-01).
// When Google is set up in Supabase, set google: true and email: false.
export const SIGN_IN = { google: false, email: true };

export const COMPANY_DOMAIN = 'firstcircle.com';
export const QUEUE_MAX = 3;
// Shown at the bottom of the app as "Test Build Version X.Y.Z". Matches the test-build-X.Y.Z branch of each release.
export const APP_VERSION = '1.10.0';
