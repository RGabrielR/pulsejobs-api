const { PrismaClient, Role } = require('@prisma/client');
const bcrypt = require('bcrypt');

const prisma = new PrismaClient();

async function upsertUser(email, password, role) {
  const passwordHash = await bcrypt.hash(password, 10);

  return prisma.user.upsert({
    where: { email },
    update: {
      passwordHash,
      role,
    },
    create: {
      email,
      passwordHash,
      role,
    },
  });
}

function requiredPassword(name) {
  const password = process.env[name];
  if (!password || password.length < 12) {
    throw new Error(`${name} is required (12 characters or more).`);
  }
  return password;
}

async function main() {
  await upsertUser('admin@pulsejobs.dev', requiredPassword('SEED_ADMIN_PASSWORD'), Role.ADMIN);
  await upsertUser('user@pulsejobs.dev', requiredPassword('SEED_USER_PASSWORD'), Role.USER);

  console.log('Seed completed.');
}

main()
  .catch((error) => {
    console.error('Seed failed:', error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });