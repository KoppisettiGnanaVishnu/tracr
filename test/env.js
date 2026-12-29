// Import first in tests that touch the database. Setting these before dotenv
// runs guarantees a DATABASE_URL in .env (possibly production) is never used.
process.env.DATABASE_URL = "";
process.env.TRACR_DATA_DIR = "memory://";
