// 全部为手工构造的虚构测试数据；不进入浏览器应用。
export const seed = {
  member: {
    login: 'test-first-member',
    oneTimePassword: 'first-member-test-1',
  },
  other: { login: 'test-member', password: 'member-password-1' },
  admin: {
    login: 'test-admin',
    password: 'admin-password-1',
    secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
  },
  setupAdmin: { login: 'review:operator', password: 'setup-password-1' },
  icpMember: {
    login: 'test-icp-first-member',
    oneTimePassword: 'icp-first-member-test-1',
  },
  icpSetupAdmin: {
    login: 'test-icp-setup-admin',
    password: 'icp-setup-admin-test-1',
  },
};

// 只写入每次新建的 E2E 专用库，供非登录功能测试使用。
export const recordSessions = {
  other: 'fictional-record-member-session',
  admin: 'fictional-record-admin-session',
};

export const icpSessions = {
  icpMember: 'fictional-icp-member-session',
  icpSetupAdmin: 'fictional-icp-admin-session',
};

export const planSessions = {
  owner: 'fictional-plan-owner-session',
  leader: 'fictional-plan-leader-session',
};
