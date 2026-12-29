// The addresses that are not the public internet: a model's address that resolves to one never gets a key.
import { BlockList } from "node:net";

export const notPublic = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3]]) notPublic.addSubnet(net, bits);
// (64:ff9b and 2002: carry an IPv4 address inside, which may be a private one)
for (const [net, bits] of [["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) notPublic.addSubnet(net, bits, "ipv6");
