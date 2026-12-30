/** Akun demo publik (kredensialnya ada di README), jadi passwordnya tidak boleh diganti. */
export const DEMO_USERNAME = "demo";

export const isDemoUser = (user: { username: string }) => user.username === DEMO_USERNAME;
