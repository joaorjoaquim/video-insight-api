/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
    preset: "ts-jest",
    testEnvironment: "node",
    testMatch: ["**/__tests__/**/*.test.ts"],
    // content-disposition 3 (under @fastify/static) ships ES modules only: Node 22 loads it with require(), jest cannot.
    transform: {
        "^.+\\.tsx?$": "ts-jest",
        "node_modules[\\\\/]content-disposition[\\\\/].+\\.js$": "<rootDir>/__tests__/helpers/esm-to-cjs.js",
    },
    transformIgnorePatterns: ["node_modules[\\\\/](?!content-disposition[\\\\/])"],
};
