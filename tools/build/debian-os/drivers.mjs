// Where each Debian kernel module goes. The first matching rule wins.
//
//   boot      in the core image, and in memory to reach the system disk
//   core      in the core image
//   network   the driver pack for less common wired networks
//   wifi      the driver pack for Wi-Fi
//   storage   the driver pack for storage networks and tape
//   excluded  in none of them, with the reason
//
// A module that a core or pack module depends on always comes along, whatever
// its own group is. A module without a rule fails the build.
//
// A pack lies on the system disk. Everything needed to find and mount that
// disk therefore belongs in the core image: every controller of a disk inside
// the machine, however rare it is.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const rules = [
  [/^drivers\/net\/wireless\/virtual\//, 'excluded', 'Simulated Wi-Fi for tests'],
  // Wi-Fi comes before the network rules, which would match it too.
  [/^(?:drivers\/net\/wireless|net\/(?:wireless|mac80211|rfkill)|drivers\/bcma|drivers\/ssb)\//, 'wifi', 'Wi-Fi adapters and the wireless stack'],

  // The system disk.
  [/^drivers\/(?:ata\/pata_pcmcia|scsi\/pcmcia\/.+)$/, 'excluded', 'Laptop card slots'],
  [/^drivers\/(?:ata\/.+|nvme\/host\/(?:nvme|nvme-core|nvme-apple)|pci\/controller\/(?:vmd|pci-hyperv(?:-intf)?))$/, 'boot', 'IDE, SATA and NVMe system disks'],
  [/^drivers\/(?:mmc\/(?:core\/mmc_(?:core|block)|host\/(?:cqhci|sdhci(?:-.+)?|sdhci_.+|bcm2835|dw_mmc.*|rtsx_pci_sdmmc))|misc\/cardreader\/rtsx_pci|ufs\/.+)$/, 'boot', 'eMMC, SD and UFS system disks'],
  [/^drivers\/(?:scsi\/(?:scsi_mod|scsi_common|sd_mod|3w-(?:9xxx|sas|xxxx)|BusLogic|a100u2w|aacraid\/.+|advansys|aic7xxx\/.+|aic94xx\/.+|am53c974|arcmsr\/.+|atp870u|dc395x|dmx3191d|esas2r\/.+|esp_scsi|hisi_sas\/.+|hpsa|hptiop|initio|ipr|ips|isci\/.+|megaraid(?:\/.+)?|mpi3mr\/.+|mpt3sas\/.+|mvsas\/.+|mvumi|myr[bs]|pm8001\/.+|pmcraid|qla1280|smartpqi\/.+|stex|sym53c8xx_2\/.+|wd719x)|message\/fusion\/(?:mptbase|mptscsih|mptspi|mptsas))$/, 'boot', 'Disk controllers and RAID cards that can hold the system disk'],
  [/^drivers\/(?:block\/(?:virtio_blk|xen-blkfront)|scsi\/(?:virtio_scsi|vmw_pvscsi|hv_storvsc|xen-scsifront)|hv\/hv_(?:vmbus|utils)|virtio\/virtio(?:_ring|_mmio|_pci(?:_modern_dev|_legacy_dev)?)?|char\/hw_random\/virtio-rng)$/, 'boot', 'System disks and buses of virtual machines'],
  [/^drivers\/usb\/(?:storage\/(?:usb-storage|uas)|common\/.+|core\/usbcore|host\/(?:[eoux]hci-.+|fsl-mph-dr-of)|dwc3\/dwc3(?:-pci)?)$/, 'boot', 'USB install media, disks, keyboards and network adapters'],
  [/^(?:fs\/erofs\/erofs|drivers\/md\/dm-(?:mod|verity))$/, 'boot', 'The system partitions, checked while they are read'],
  [/^drivers\/block\/loop$/, 'boot', 'A system that runs from memory'],
  [/^fs\/(?:ext4\/ext4|jbd2\/jbd2|mbcache|overlayfs\/overlay)$/, 'core', 'The state partition and extension images'],
  [/^fs\/autofs\/autofs4$/, 'core', 'Mount the EFI system partition when it is used'],
  // The ESP uses VFAT defaults. Linux requests the code page and charset
  // at mount time, so they are absent from the hard module dependencies.
  [/^fs\/(?:fat\/(?:fat|vfat)|nls\/nls_(?:base|cp437|ascii))$/, 'core', 'Mount the EFI system partition for boot image updates'],
  [/^fs\/efivarfs\/efivarfs$/, 'boot', 'Read which disk the machine started from, and the tries of a new release'],
  [/^drivers\/md\/dm-(?:crypt|bufio|integrity)$/, 'core', 'Volumes and disk encryption'],
  [/^(?:arch\/(?:arm64|x86)\/crypto|crypto|lib)\//, 'core', 'Ciphers and checksums that filesystems, the mesh and disk encryption request by name'],

  // The node network.
  [/^drivers\/net\/(?:virtio_net|vmxnet3\/vmxnet3|hyperv\/hv_netvsc|xen-netfront)$/, 'core', 'Wired network of virtual machines'],
  [/^drivers\/net\/ethernet\/(?:intel\/(?:e1000\/e1000|e1000e\/e1000e|igb\/igb|igc\/igc)|realtek\/r8169|broadcom\/(?:tg3|genet\/genet)|cadence\/macb)$/, 'core', 'Common wired network ports'],
  [/^drivers\/net\/usb\/(?:usbnet|r8152|ax88179_178a|cdc_(?:ether|ncm)|lan78xx|smsc95xx)$/, 'core', 'Common USB network adapters and the ports of earlier Raspberry Pis'],
  [/^drivers\/net\/(?:mii|mdio\/(?:fwnode_mdio|of_mdio|acpi_mdio|mdio-bcm-unimac)|phy\/(?:libphy|phylink|fixed_phy|mdio_devres|realtek\/realtek|realtek|broadcom|bcm-phy-lib|bcm7xxx|marvell|microchip|smsc))$/, 'core', 'Link chips of the core network ports'],

  // What Canaveral and its runtimes ask of the kernel itself.
  [/^(?:drivers\/net\/(?:wireguard\/wireguard|veth|tun|tap|dummy|vxlan\/vxlan)|net\/(?:bridge\/(?:bridge|br_netfilter)|8021q\/8021q|802\/.+|llc\/llc|packet\/.+|unix\/.+|netlink\/.+))$/, 'core', 'The encrypted mesh and workload networks'],
  [/^net\/(?:netfilter\/(?:nf_.+|nft_.+|nfnetlink(?:_queue|_log)?)|ipv[46]\/netfilter\/(?:nf_.+|nft_.+)|bridge\/netfilter\/(?:nf_.+|nft_.+))$/, 'core', 'Isolation, port forwarding and address translation with nftables'],
  [/^(?:arch\/x86\/kvm|virt\/lib|drivers\/vhost|net\/vmw_vsock)\//, 'core', 'Virtual machines'],

  // The machine itself.
  [/^drivers\/input\/evdev$/, 'core', 'Passes the power button on to systemd-logind'],
  [/^drivers\/(?:char\/tpm|watchdog)\//, 'core', 'The security chip, and a restart when the kernel hangs'],
  [/^drivers\/(?:hid\/(?:hid|hid-generic|hid-hyperv|usbhid\/usbhid)|acpi\/(?:button|fan|ac|battery)|hwmon\/(?:coretemp|k10temp)|cpufreq\/(?:acpi-cpufreq|cppc_cpufreq|cpufreq-dt|raspberrypi-cpufreq)|thermal\/(?:intel\/(?:x86_pkg_temp_thermal|intel_powerclamp)|broadcom\/.+)|reset\/reset-raspberrypi|char\/hw_random\/(?:bcm2835-rng|iproc-rng200|arm_smccc_trng)|i2c\/busses\/i2c-bcm2835|nvmem\/nvmem-rmem|gpio\/.*raspberrypi.*|rtc\/rtc-efi|firmware\/(?:efi\/.+|qemu_fw_cfg))$/, 'core', 'Keyboard, power button, cooling and boot support of the machine'],

  // Drivers for hardware that not every node has.
  [/^(?:drivers\/net\/(?:can|hamradio|ieee802154|arcnet|fddi|hippi|plip|slip|wan)|net\/(?:can|ieee802154|mac802154|6lowpan|ax25|netrom|rose|appletalk|lapb|x25|phonet))\//, 'excluded', 'Fieldbus, radio and retired links do not carry a node network'],
  [/^drivers\/net\/(?:wwan|ppp|dsa|netdevsim|ipa|xen-netback)\//, 'excluded', 'Mobile, dial-up and switch hardware is not a node network'],
  [/^drivers\/net\//, 'network', 'Less common wired network ports and link drivers'],
  [/^drivers\/(?:ata|nvme|scsi|message|nvdimm|dax|cxl|infiniband|ptp|pps|dca|mmc|cdrom)\//, 'storage', 'Storage networks, tape and optical drives'],
  [/^drivers\/(?:md|block|target)\//, 'storage', 'Software RAID, replicated and network block devices'],

  // The rest is not a network, Wi-Fi or disk driver of a node.
  [/^net\/(?:netfilter|ipv[46]|bridge\/netfilter)\//, 'excluded', 'Older iptables matches and optional protocols. Canaveral uses nftables'],
  [/^net\//, 'excluded', 'Optional network protocols without a user in the core image'],
  [/^fs\//, 'excluded', 'Nodes only use ext4, EROFS and FAT'],
  [/^(?:sound|drivers\/(?:media|input|video|accessibility|soundwire|slimbus|leds|gnss|isdn|comedi|staging))\//, 'excluded', 'Sound, cameras, screens and other desktop hardware'],
  [/^drivers\/(?:gpu|accel)\//, 'excluded', 'GPU drivers belong in runtime add-ons'],
  [/^(?:drivers\/(?:bluetooth|nfc|firewire|pcmcia|memstick|parport|w1|iio|hid|thunderbolt|atm|tty|usb|misc|uio|pwm|spi|i2c|i3c|gpio|hwmon|mux|counter|extcon|char)|block)\//, 'excluded', 'Peripherals and sensors that no node function uses'],
  [/^drivers\/(?:clk|regulator|soc|phy|pinctrl|mfd|interconnect|devfreq|pmdomain|remoteproc|rpmsg|mailbox|irqchip|hwspinlock|reset|nvmem|dma|memory|bus|power|perf|hwtracing|iommu|thermal|cpufreq|tee|rtc|firmware|mtd)\//, 'excluded', 'Chips of boards without UEFI, and board tuning'],
  [/^(?:drivers\/(?:platform|edac|ras|powercap|acpi|pci|xen|hv|virt|virtio|vdpa|vfio|android|base|crypto|watchdog)|arch|cpu|mm|virt)\//, 'excluded', 'Laptop features, diagnostics and passthrough without a user in the core image'],
  [/^(?:msr|cpuid)$/, 'excluded', 'Raw processor access'],
];

export const driverPacks = ['network', 'storage', 'wifi'];

const moduleName = path => path.split('/').at(-1).replace(/\.ko(?:\.(?:xz|zst|gz))?$/, '').replaceAll('-', '_');

export function driverGroup(path) {
  const name = path.replace(/^kernel\//, '').replace(/\.ko(?:\.(?:xz|zst|gz))?$/, '');
  const [, group, reason] = rules.find(([pattern]) => pattern.test(name)) ??
    [null, 'review', 'Add a rule for this module in tools/build/debian-os/drivers.mjs'];
  return { group, reason };
}

// Returns the modules of each group, with everything they load. The boot set
// is part of the core set. A pack leaves out what the core image has.
export function planDrivers(root, release) {
  const lines = name => readFileSync(join(root, 'usr/lib/modules', release, name), 'utf8').split('\n').filter(Boolean);
  const dependencies = new Map(lines('modules.dep').map(line => {
    const [module, list] = line.split(':');
    return [module, list.trim().split(/\s+/).filter(Boolean)];
  }));
  const modules = [...dependencies.keys()];
  const placed = new Map(modules.map(module => [module, driverGroup(module)]));
  const unplaced = modules.filter(module => placed.get(module).group === 'review');
  if (unplaced.length) throw new Error(`Drivers without a rule in drivers.mjs:\n${unplaced.join('\n')}`);

  // A soft dependency names a module or one of its aliases. The driver works
  // without some of them, but r8169 for one never finds its link chip.
  const providers = new Map(modules.map(module => [moduleName(module), [module]]));
  for (const line of lines('modules.alias')) {
    const [, alias, name] = line.split(/\s+/);
    const module = providers.get(name?.replaceAll('-', '_'));
    if (alias && module && !/[*?[]/.test(alias)) providers.set(alias, [...providers.get(alias) ?? [], ...module]);
  }
  for (const line of lines('modules.softdep')) {
    const [kind, owner, ...requests] = line.split(/\s+/);
    const module = kind === 'softdep' && providers.get(owner.replaceAll('-', '_'))?.[0];
    if (!module) continue;
    for (const request of requests.filter(name => !/^(?:pre|post):$/.test(name))) {
      dependencies.get(module).push(...providers.get(request) ?? providers.get(request.replaceAll('-', '_')) ?? []);
    }
  }

  const closure = (groups, without = new Set()) => {
    const selected = new Set(modules.filter(module => groups.includes(placed.get(module).group) && !without.has(module)));
    for (const module of selected) {
      for (const dependency of dependencies.get(module) ?? []) if (!without.has(dependency)) selected.add(dependency);
    }
    return selected;
  };
  const core = closure(['boot', 'core']);
  return { boot: closure(['boot']), core, packs: new Map(driverPacks.map(name => [name, closure([name], core)])),
    excluded: modules.filter(module => placed.get(module).group === 'excluded').length, placed };
}
