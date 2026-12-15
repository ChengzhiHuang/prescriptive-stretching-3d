// Bone-local centres, in millimetres, for the closed teaching bundles.
// Contact markers remain on the skin. A tendon disk and the swept
// contracting belly need room on the inside of that same boundary.
// Variants of one stretch share their landmarks and wrapping points.
type TissueLandmark = readonly [name: string, joint: string, xMM: number, yMM: number, zMM: number];
export const tissueLandmarks: readonly TissueLandmark[] = [
  // upper-trapezius
  ['trapezius_occiputR', 'head', -30.4, 32.9, -50.4],
  ['trapezius_c_transverseR', 'neck', -19.8, 57.2, -6.2],
  ['nape_wrapR', 'thoracic', -29.2, 261.3, 21.4],
  ['trapezius_clavicle_latR', 'clavicleR', -124.6, -10.5, -86.4],
  ['trapezius_c4', 'neck', -4.9, 33.7, -16.6],
  ['upper_trap_wrapR', 'thoracic', -37.6, 247.4, 6.7],
  ['trapezius_acromionR', 'clavicleR', -158.8, -16.4, -92.5],
  ['trapezius_c7', 'neck', -7.8, 16.4, -16.6],
  ['lower_trap_wrapR', 'thoracic', -54.8, 239.2, 4.7],
  // sternocleidomastoid
  ['scm_sternum_upper', 'thoracic', -3.9, 220, 99],
  ['scm_innerR', 'neck', -14.7, 32.6, 25.7],
  ['scm_mastoidR', 'head', -55.1, 30.2, -9.9],
  ['scm_clavicle_medR', 'clavicleR', -18.9, -8.7, -28.1],
  ['scm_outerR', 'neck', -22.5, 29.6, 19.7],
  // scalenes
  ['scalene_c_transverseR', 'neck', -18.9, 52.9, 9.1],
  ['scalene_ant_wrapR', 'neck', -25.3, 8.2, 3.6],
  ['scalene_rib1R', 'thoracic', -56, 245.4, 44.3],
  ['scalene_c_transverse_upperR', 'neck', -18.5, 72, 3.6],
  ['scalene_mid_wrapR', 'neck', -24.9, 5.3, -2.5],
  ['scalene_rib2R', 'thoracic', -74, 217.6, 67.5],
  // suboccipitals
  ['suboccipital_occiputR', 'head', -23, 45, -64],
  ['suboccipital_occiputL', 'head', 23, 45, -64],
  // levator-scapulae-1
  ['levator_c_transverse_upperR', 'neck', -15.7, 70.8, 2.6],
  ['levator_upper_wrapR', 'neck', -21.3, 10.5, -3],
  ['levator_scapula_sup_angleR', 'clavicleR', -52.2, -45.9, -125.6],
  ['levator_c_transverseR', 'neck', -17.7, 37.7, -8.9],
  ['levator_lower_wrapR', 'neck', -21.8, 7.7, -6.1],
  // pectoralis-minor-standing
  ['pecMinor_ribs_3_5R', 'thoracic', -87.5, 162.3, 101.8],
  ['pecMinor_coracoidR', 'clavicleR', -135.2, -14.2, -64.2],
  ['pecMinor_ribs_3_5L', 'thoracic', 87.5, 162.3, 101.8],
  ['pecMinor_coracoidL', 'clavicleL', 135.2, -14.2, -64.2],
  // middle-trapezius-rhomboids-standing
  ['rhomboid_t1_spinous', 'thoracic', -3.1, 225, -33.6],
  ['rhomboid_acromionR', 'clavicleR', -155.2, -29.2, -102.5],
  ['rhomboid_t4_spinous', 'thoracic', -3, 196, -30],
  // latissimus-dorsi-standing
  ['lat_axillary_centerR', 'clavicleR', -152.9, -5.2, -82.3],
  ['lat_medial_centerR', 'thoracic', -104.3, 197.8, 14.6],
  // infraspinatus-1
  ['infra_fossa_superiorR', 'clavicleR', -80.3, -19.8, -106.3],
  ['infra_lower_capsuleR', 'clavicleR', -116.7, -25.2, -100.2],
  ['infra_shoulder_post_capsuleR', 'clavicleR', -124.1, -18.4, -113.5],
  ['infra_humerus_greater_tubercleR', 'shoulderR', -11.1, -37.9, -29.5],
  ['infra_fossa_inferiorR', 'clavicleR', -72.9, -57.7, -106.5],
  // teres-major
  ['teres_scapula_inf_angleR', 'clavicleR', -66.1, -89.2, -105.5],
  ['teres_shoulder_inf_capsuleR', 'clavicleR', -94.3, -53.0, -86.7],
  ['teres_neckR', 'shoulderR', 5.5, -7.7, -9.1],
  ['teres_humerus_med_crestR', 'shoulderR', 0.3, -66.0, 6.4],
  // supraspinatus-1
  ['supra_fossa_centerR', 'clavicleR', -96.3, 3.7, -115.5],
  ['supra_acromionR', 'clavicleR', -170.9, -1.9, -82.7],
  ['supra_humerus_greater_tubercleR', 'shoulderR', -33.3, -24.7, -16.5],
  // gluteus-maximus
  ['gluteus_lateral_wrapR', 'pelvis', -88.0, -40.0, -19.3],
  ['gluteus_iliac_crestR', 'pelvis', -109.8, 48.9, -6.3],
  ['gluteus_hip_post_wrapR', 'pelvis', -76, -72, -39],
  ['gluteus_gluteal_tuberosityR', 'hipR', -30.4, -104.6, -36.8],
  ['gluteus_sacrum_postR', 'pelvis', -38, 12.4, -47.2],
  // gluteus-medius-minimus
  ['gluteal_iliac_crestR', 'pelvis', -101.6, 52.6, -4.1],
  ['gluteal_hip_post_wrapR', 'pelvis', -79, -56.5, -50.8],
  ['gluteal_greater_trochanterR', 'hipR', -46.9, -31.7, -13.4],
  ['gluteal_hip_lat_wrapR', 'pelvis', -110.5, -39.5, 7.2],
  ['gluteal_trochanter_anteriorR', 'hipR', -43.4, -36, 11.3],
  // piriformis-seated
  ['piriformis_sacrum_antR', 'pelvis', -22.1, -4.4, -53.5],
  ['piriformis_hip_post_wrapR', 'pelvis', -87.7, -56.9, -46.2],
  ['piriformis_greater_trochanterR', 'hipR', -47.2, -31.8, -16.3],
  ['piriformis_thigh_mid_postR', 'hipR', 0, -223.6, -38],
  ['piriformis_sacrum_ant_lowerR', 'pelvis', -26.7, -27.2, -55.9],
  ['piriformis_lower_guideR', 'pelvis', -86.3, -41.3, -59.7],
  // quadratus-lumborum-lying
  ['ql_iliac_crestR', 'pelvis', -114.3, 50.9, 5.8],
  ['ql_rib12R', 'thoracic', -76.9, 12.7, 23.3],
  // psoas-iliacus
  ['iliopsoas_t12_l4_antR', 'lumbar', -28.1, 94.5, 15.9],
  ['iliopsoas_pubisR', 'pelvis', -33, -38.1, 49.5],
  ['iliopsoas_lesser_trochanterR', 'hipR', 18.9, -56, -10],
  // rectus-femoris-supine
  ['rectus_aiisR', 'pelvis', -90.4, -13.3, 56.7],
  ['rectus_thigh_ant_midR', 'hipR', 1, -208.3, 29.9],
  ['rectus_patella_antR', 'kneeR', 0.3, 4.2, 27],
  ['rectus_tibial_tuberosityR', 'kneeR', 0, -48.5, 24.3],
  // tensor-fasciae-latae
  ['tfl_asisR', 'pelvis', -92.7, 28.4, 52],
  ['tfl_hip_lat_wrapR', 'pelvis', -101, -39.8, 11.3],
  ['tfl_thigh_lat_itbR', 'hipR', -48.9, -209.1, 1.5],
  ['itb_distalR', 'hipR', -28.9, -408.1, 18.8],
  ['tfl_gerdy_tubercleR', 'kneeR', -15.5, -25.1, 23.7],
  // hamstrings
  ['hamstring_ischial_tuberosityR', 'pelvis', -68.2, -68.3, -48.1],
  ['hamstring_thigh_mid_postR', 'hipR', 3, -223.7, -35.2],
  ['hamstring_fibula_headR', 'kneeR', -26.7, -41.6, -14.8],
  // short-adductors
  ['adductor_pubisR', 'pelvis', -28.2, -48.5, 71.8],
  ['adductor_femur_linea_asperaR', 'hipR', 15.7, -189.6, -21],
  // gracilis
  ['gracilis_pubisR', 'pelvis', -39.4, -52.3, 58.6],
  ['gracilis_femur_condyle_medR', 'hipR', 17.3, -404, -26.3],
  ['gracilis_pes_anserinusR', 'kneeR', 27.3, -52.3, 12.3],
  // gastrocnemius
  ['gastroc_femur_condyle_medR', 'hipR', 25.2, -403.6, -25.6],
  ['gastroc_knee_post_wrapR', 'kneeR', -0.2, -9.5, -34.5],
  ['gastroc_calf_belly_lowerR', 'kneeR', -10.9, -215.7, -35.7],
  ['gastroc_achilles_midR', 'kneeR', -9.2, -324.6, -24.3],
  ['gastroc_calcaneusR', 'ankleR', -3.4, -23.4, -36.6],
  ['gastroc_femur_condyle_latR', 'hipR', -24.3, -404.6, -25.9],
  // soleus
  ['soleus_achilles_midR', 'kneeR', -2.5, -323.5, -28.5],
  ['soleus_calcaneusR', 'ankleR', -1.4, -25.9, -44],
  // tibialis-anterior
  ['tibialis_lateral_shaftR', 'kneeR', -20.8, -125.3, 15.9],
  ['tibialis_ankle_ant_retinaculumR', 'kneeR', -2.5, -397.3, 20.5],
  ['tibialis_medial_cuneiformR', 'ankleR', 26.4, -33.2, 68.7],
  // biceps-brachii
  ['biceps_supraglenoid_tubercleR', 'clavicleR', -160.2, 6.1, -90.2],
  ['biceps_shoulder_ant_capsuleR', 'clavicleR', -161.4, -8, -63.5],
  ['biceps_humerus_bicipital_ridgeR', 'shoulderR', -11.7, -92.4, 12.3],
  ['biceps_radial_tuberosityR', 'elbowR', -11.9, -44.6, 12.4],
  ['biceps_coracoidR', 'clavicleR', -137.6, -14.7, -63.7],
  // triceps-brachii
  ['triceps_infraglenoid_tubercleR', 'clavicleR', -153.7, -24.2, -94.6],
  ['triceps_proximalR', 'shoulderR', -6.2, -47.3, -7],
  ['triceps_humerus_post_shaftR', 'shoulderR', -10, -133, -14.9],
  ['triceps_elbow_post_wrapR', 'shoulderR', -5.7, -257, -11.2],
  ['triceps_olecranonR', 'ulnaR', -6, 10.3, 1.8],
  // forearm-flexors
  ['flexor_humerus_med_epicondyleR', 'shoulderR', 3.6, -269.2, -7.1],
  ['flexor_midR', 'elbowR', -9.8, -105.9, 3.2],
  ['flexor_distalR', 'elbowR', -4.9, -171.8, 1.2],
  ['flexor_carpal_tunnelR', 'wristR', -8.1, -0.1, 4.3],
  ['palm_wrapR', 'wristR', -13, -38, 5.5],
  ['palm_fingers_flexorR', 'wristR', -17, -76, 6],
  ['ulnaris_midR', 'elbowR', -6.3, -101.8, 2.5],
  ['ulnaris_distalR', 'elbowR', -3.2, -195, -0.5],
  ['ulnaris_wrapR', 'elbowR', -7, -261.4, 5.2],
  ['flexor_pisiformR', 'wristR', -12.1, -48.2, -11.1],
  // forearm-extensors
  ['extensor_humerus_lat_epicondyleR', 'shoulderR', -6.3, -273.9, 2.5],
  ['extensor_midR', 'elbowR', -5.4, -113.2, 2.4],
  ['extensor_wrist_dorsalR', 'elbowR', -6.4, -256.9, -1.6],
  ['metacarpal_midR', 'wristR', -16.6, -45, 5.4],
  ['dorsal_fingers_extensorR', 'wristR', -17.7, -74.9, 7],
  ['extensor_wrist_ulnarR', 'elbowR', -9, -255.1, -5.2],
  ['metacarpal_5_extensorR', 'wristR', -11.5, -43.3, -19.4],
  // extensor-carpi-radialis
  ['carpi_humerus_lat_epicondyleR', 'shoulderR', -9.5, -269.7, 3.8],
  ['carpi_radial_midR', 'elbowR', -6.4, -120.4, 0.8],
  ['carpi_wrist_radialR', 'elbowR', -5, -248, -1.8],
  ['metacarpal_radialR', 'wristR', -11.1, -52.2, 3.3],
  ['carpi_wrist_dorsalR', 'elbowR', -4.8, -247.2, -3.2],
  ['metacarpal_centralR', 'wristR', -11.1, -50.1, -3.1],
];
