export const toMsg = (m: any) => ({
  id: String(m._id),
  sender: String(m.sender),
  receiver: String(m.receiver),
  ciphertext: m.ciphertext,
  nonce: m.nonce,
  type: m.type,
  status: m.status,
  clientId: m.clientId,
  createdAt: m.createdAt,
});