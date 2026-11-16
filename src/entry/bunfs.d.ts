/** The program's entry module lives in Bun's virtual file system and exists only while bundling: the build plugin resolves it from the executable. */
declare module "/$bunfs/*";
