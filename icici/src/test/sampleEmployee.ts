/** The details Admin enters for a new employee, for tests. */
export const sampleEmployee = (over: Record<string, unknown> = {}): Record<string, any> => ({
    username: 'anita', name: 'S Anita Devi', password: 'pass-word-1', address: '12 Car Street', city: 'Erode', pincode: '638001',
    mobile: '+91 9000000001', contactEmail: 'anita@example.com', dateOfJoining: '2026-10-01',
    salary: { basic: 6829, vda: 7353, internetAllowance: 818 }, ...over,
});
