// Bangladesh divisions, districts and upazilas (local reference data).
// Upazila names from ifahimreza/bangladesh-geojson (MIT); divisions/districts standard.

export interface BangladeshDistrict {
  id: string;
  name: string;
  bnName: string;
  center: [number, number];
  upazilas: string[];
}

export interface BangladeshDivision {
  id: string;
  name: string;
  districts: BangladeshDistrict[];
}

export const BANGLADESH_DIVISIONS: readonly BangladeshDivision[] = [{"id":"barishal","name":"Barishal","districts":[{"id":"barguna","name":"Barguna","bnName":"বরগুনা","center":[90.193,22.181],"upazilas":["Amtali","Bamna","Barguna Sadar","Betagi","Patharghata","Taltali"]},{"id":"barishal","name":"Barishal","bnName":"বরিশাল","center":[90.325,22.762],"upazilas":["Agailjhara","Babuganj","Bakerganj","Banaripara","Barisal Sadar","Gaurnadi","Hizla","Mehendiganj","Muladi","Wazirpur"]},{"id":"bhola","name":"Bhola","bnName":"ভোলা","center":[90.766,22.387],"upazilas":["Bhola Sadar","Burhanuddin","Char Fasson","Daulatkhan","Lalmohan","Manpura","Tazumuddin"]},{"id":"jhalokati","name":"Jhalokati","bnName":"ঝালকাঠি","center":[90.16,22.536],"upazilas":["Jhalokati Sadar","Kathalia","Nalchity","Rajapur"]},{"id":"patuakhali","name":"Patuakhali","bnName":"পটুয়াখালী","center":[90.46,22.259],"upazilas":["Bauphal","Dashmina","Dumki","Galachipa","Kalapara","Mirzaganj","Patuakhali Sadar","Rangabali"]},{"id":"pirojpur","name":"Pirojpur","bnName":"পিরোজপুর","center":[90.0,22.545],"upazilas":["Bhandaria","Kaukhali","Mathbaria","Nazirpur","Nesarabad","Pirojpur Sadar","Zianagar"]}]},{"id":"chattogram","name":"Chattogram","districts":[{"id":"bandarban","name":"Bandarban","bnName":"বান্দরবান","center":[92.389,21.757],"upazilas":["Ali kadam","Bandarban Sadar","Lama","Naikhongchhari","Rowangchhari","Ruma","Thanchi"]},{"id":"brahmanbaria","name":"Brahmanbaria","bnName":"ব্রাহ্মণবাড়িয়া","center":[91.118,23.957],"upazilas":["Akhaura","Ashuganj","Bancharampur","Bijoynagar","Brahmanbaria Sadar","Kasba","Nabinagar","Nasirnagar","Sarail","Shahbazpur Town"]},{"id":"chandpur","name":"Chandpur","bnName":"চাঁদপুর","center":[90.834,23.252],"upazilas":["Chandpur Sadar","Faridganj","Haimchar","Haziganj","Kachua","Matlab Dakkhin","Matlab Uttar","Shahrasti"]},{"id":"chattogram","name":"Chattogram","bnName":"চট্টগ্রাম","center":[92.042,22.423],"upazilas":["Anwara","Banshkhali","Boalkhali","Chandanaish","Fatikchhari","Hathazari","Lohagara","Mirsharai","Patiya","Rangunia","Raozan","Sandwip","Satkania","Sitakunda"]},{"id":"coxs-bazar","name":"Cox's Bazar","bnName":"কক্স বাজার","center":[92.077,21.36],"upazilas":["Chakaria","Cox's Bazar Sadar","Eidgaon","Kutubdia","Maheshkhali","Pekua","Ramu","Teknaf","Ukhia"]},{"id":"cumilla","name":"Cumilla","bnName":"কুমিল্লা","center":[91.081,23.425],"upazilas":["Barura","Brahmanpara","Burichong","Chandina","Chauddagram","Comilla Sadar","Comilla Sadar South","Daudkandi","Debidwar","Homna","Laksam","Meghna","Monohorgonj","Muradnagar","Nangalkot","Titas"]},{"id":"feni","name":"Feni","bnName":"ফেনী","center":[91.401,23.019],"upazilas":["Chagalnaiya","Daganbhyan","Feni Sadar","Fhulgazi","Parshuram","Sonagazi"]},{"id":"khagrachari","name":"Khagrachari","bnName":"খাগড়াছড়ি","center":[91.959,23.237],"upazilas":["Dighinala","Khagrachhari","Lakshmichhari","Mahalchhari","Manikchhari","Matiranga","Panchhari","Ramgarh"]},{"id":"lakshmipur","name":"Lakshmipur","bnName":"লক্ষ্মীপুর","center":[90.862,22.869],"upazilas":["Komol Nagar","Lakshmipur Sadar","Raipur","Ramganj","Ramgati"]},{"id":"noakhali","name":"Noakhali","bnName":"নোয়াখালী","center":[91.141,22.784],"upazilas":["Begumganj","Chatkhil","Companyganj","Hatia","Kobirhat","Noakhali Sadar","Shenbag","Sonaimuri","Suborno Char"]},{"id":"rangamati","name":"Rangamati","bnName":"রাঙ্গামাটি","center":[92.221,22.809],"upazilas":["Bagaichhari","Barkal","Belaichhari","Juraichhari","Kaptai","Kaukhali","Langadu","Nannerchar","Rajasthali","Rangamati Sadar"]}]},{"id":"dhaka","name":"Dhaka","districts":[{"id":"dhaka","name":"Dhaka","bnName":"ঢাকা","center":[90.357,23.781],"upazilas":["Dhamrai","Dohar","Keraniganj","Nawabganj","Savar"]},{"id":"faridpur","name":"Faridpur","bnName":"ফরিদপুর","center":[89.863,23.46],"upazilas":["Alfadanga","Bhanga","Boalmari","Charbhadrasan","Faridpur Sadar","Madhukhali","Nagarkanda","Sadarpur","Shaltha"]},{"id":"gazipur","name":"Gazipur","bnName":"গাজীপুর","center":[90.428,24.1],"upazilas":["Gazipur Sadar","Kaliakior","Kaliganj","Kapasia","Sripur","Tongi"]},{"id":"gopalganj","name":"Gopalganj","bnName":"গোপালগঞ্জ","center":[89.866,23.108],"upazilas":["Gopalganj Sadar","Kashiani","Kotalipara","Muksudpur","Tungipara"]},{"id":"kishoreganj","name":"Kishoreganj","bnName":"কিশোরগঞ্জ","center":[90.926,24.328],"upazilas":["Astagram","Bajitpur","Bhairab","Hossainpur","Itna","Karimganj","Katiadi","Kishoreganj Sadar","Kuliarchar","Mithamain","Nikli","Pakundia","Tarail"]},{"id":"madaripur","name":"Madaripur","bnName":"মাদারীপুর","center":[90.123,23.229],"upazilas":["Dasar","Kalkini","Madaripur Sadar","Rajoir","Shibchar"]},{"id":"manikganj","name":"Manikganj","bnName":"মানিকগঞ্জ","center":[89.939,23.837],"upazilas":["Daulatpur","Ghior","Harirampur","Manikganj Sadar","Saturia","Shibalaya","Singair"]},{"id":"munshiganj","name":"Munshiganj","bnName":"মুন্সিগঞ্জ","center":[90.434,23.528],"upazilas":["Gazaria","Lohajang","Munshiganj Sadar","Sirajdikhan","Sreenagar","Tongibari"]},{"id":"narayanganj","name":"Narayanganj","bnName":"নারায়াণগঞ্জ","center":[90.617,23.723],"upazilas":["Araihazar","Bandar","Narayanganj Sadar","Rupganj","Siddhirganj","Sonargaon"]},{"id":"narsingdi","name":"Narsingdi","bnName":"নরসিংদী","center":[90.802,23.987],"upazilas":["Belabo","Monohardi","Narsingdi Sadar","Palash","Raipura, Narsingdi","Shibpur"]},{"id":"rajbari","name":"Rajbari","bnName":"রাজবাড়ি","center":[89.579,23.729],"upazilas":["Baliakandi","Goalandaghat","Kalukhali","Pangsha","Rajbari Sadar"]},{"id":"shariatpur","name":"Shariatpur","bnName":"শরীয়তপুর","center":[90.409,23.24],"upazilas":["Bhedarganj","Damudya","Gosairhat","Jajira","Naria","Shariatpur Sadar"]},{"id":"tangail","name":"Tangail","bnName":"টাঙ্গাইল","center":[89.999,24.363],"upazilas":["Basail","Bhuapur","Delduar","Dhanbari","Ghatail","Gopalpur","Kalihati","Madhupur","Mirzapur","Nagarpur","Sakhipur","Tangail Sadar"]}]},{"id":"khulna","name":"Khulna","districts":[{"id":"bagerhat","name":"Bagerhat","bnName":"বাগেরহাট","center":[89.755,22.532],"upazilas":["Bagerhat Sadar","Chitalmari","Fakirhat","Kachua","Mollahat","Mongla","Morrelganj","Rampal","Sarankhola"]},{"id":"chuadanga","name":"Chuadanga","bnName":"চুয়াডাঙ্গা","center":[88.82,23.583],"upazilas":["Alamdanga","Chuadanga Sadar","Damurhuda","Jibannagar"]},{"id":"jashore","name":"Jashore","bnName":"যশোর","center":[89.136,23.084],"upazilas":["Abhaynagar","Bagherpara","Chaugachha","Jessore Sadar","Jhikargachha","Keshabpur","Manirampur","Sharsha"]},{"id":"jhenaidah","name":"Jhenaidah","bnName":"ঝিনাইদহ","center":[89.122,23.509],"upazilas":["Harinakunda","Jhenaidah Sadar","Kaliganj","Kotchandpur","Maheshpur","Shailkupa"]},{"id":"khulna","name":"Khulna","bnName":"খুলনা","center":[89.412,22.522],"upazilas":["Batiaghata","Dacope","Dighalia","Dumuria","Koyra","Paikgachha","Phultala","Rupsa","Terokhada"]},{"id":"kushtia","name":"Kushtia","bnName":"কুষ্টিয়া","center":[89.029,23.938],"upazilas":["Bheramara","Daulatpur","Khoksa","Kumarkhali","Kushtia Sadar","Mirpur"]},{"id":"magura","name":"Magura","bnName":"মাগুরা","center":[89.455,23.465],"upazilas":["Magura Sadar","Mohammadpur","Shalikha","Sreepur"]},{"id":"meherpur","name":"Meherpur","bnName":"মেহেরপুর","center":[88.702,23.799],"upazilas":["Gangni","Meherpur Sadar","Mujib Nagar"]},{"id":"narail","name":"Narail","bnName":"নড়াইল","center":[89.531,23.131],"upazilas":["Kalia","Lohagara","Narail Sadar"]},{"id":"satkhira","name":"Satkhira","bnName":"সাতক্ষীরা","center":[89.138,22.473],"upazilas":["Assasuni","Debhata","Kalaroa","Kaliganj","Satkhira Sadar","Shyamnagar","Tala"]}]},{"id":"rajshahi","name":"Rajshahi","districts":[{"id":"bogura","name":"Bogura","bnName":"বগুড়া","center":[89.331,24.841],"upazilas":["Adamdighi","Bogra Sadar","Dhunat","Dhupchanchia","Gabtali","Kahaloo","Nandigram","Sahajanpur","Sariakandi","Sherpur","Shibganj","Sonatala"]},{"id":"joypurhat","name":"Joypurhat","bnName":"জয়পুরহাট","center":[89.093,25.06],"upazilas":["Akkelpur","Joypurhat Sadar","Kalai","Khetlal","Panchbibi"]},{"id":"naogaon","name":"Naogaon","bnName":"নওগাঁ","center":[88.74,24.871],"upazilas":["Atrai","Badalgachhi","Dhamoirhat","Manda","Mohadevpur","Naogaon Sadar","Niamatpur","Patnitala","Porsha","Raninagar","Sapahar"]},{"id":"natore","name":"Natore","bnName":"নাটোর","center":[89.089,24.4],"upazilas":["Bagatipara","Baraigram","Baraigram","Lalpur","Natore Sadar","Natore Sadar"]},{"id":"nawabganj","name":"Nawabganj","bnName":"নবাবগঞ্জ","center":[88.268,24.701],"upazilas":["Bholahat","Gomastapur","Nachole","Nawabganj Sadar","Shibganj"]},{"id":"pabna","name":"Pabna","bnName":"পাবনা","center":[89.313,24.097],"upazilas":["Atgharia","Bera","Bhangura","Chatmohar","Faridpur","Ishwardi","Pabna Sadar","Santhia","Sujanagar"]},{"id":"rajshahi","name":"Rajshahi","bnName":"রাজশাহী","center":[88.602,24.401],"upazilas":["Bagha","Bagmara","Charghat","Durgapur","Godagari","Mohanpur","Paba","Puthia","Tanore"]},{"id":"sirajgonj","name":"Sirajgonj","bnName":"সিরাজগঞ্জ","center":[89.524,24.398],"upazilas":["Belkuchi","Chauhali","Kamarkhanda","Kazipur","Raiganj","Shahjadpur","Sirajganj Sadar","Tarash","Ullahpara"]}]},{"id":"rangpur","name":"Rangpur","districts":[{"id":"dinajpur","name":"Dinajpur","bnName":"দিনাজপুর","center":[88.728,25.63],"upazilas":["Biral","Birampur","Birganj","Bochaganj","Chirirbandar","Dinajpur Sadar","Ghoraghat","Hakimpur","Kaharole","Khansama","Nawabganj","Parbatipur","Phulbari"]},{"id":"gaibandha","name":"Gaibandha","bnName":"গাইবান্ধা","center":[89.537,25.342],"upazilas":["Fulchhari","Gaibandha Sadar","Gobindaganj","Palashbari","Sadullapur","Saghata","Sundarganj"]},{"id":"kurigram","name":"Kurigram","bnName":"কুড়িগ্রাম","center":[89.67,25.807],"upazilas":["Bhurungamari","Char Rajibpur","Chilmari","Kurigram Sadar","Nageshwari","Phulbari","Rajarhat","Rowmari","Ulipur"]},{"id":"lalmonirhat","name":"Lalmonirhat","bnName":"লালমনিরহাট","center":[89.172,26.108],"upazilas":["Aditmari","Hatibandha","Kaliganj","Lalmanirhat Sadar","Patgram"]},{"id":"nilphamari","name":"Nilphamari","bnName":"নীলফামারী","center":[88.922,26.024],"upazilas":["Dimla","Domar","Jaldhaka","Kishoreganj","Nilphamari Sadar","Saidpur"]},{"id":"panchagarh","name":"Panchagarh","bnName":"পঞ্চগড়","center":[88.574,26.326],"upazilas":["Atwari","Boda","Debiganj","Panchagarh Sadar","Tetulia"]},{"id":"rangpur","name":"Rangpur","bnName":"রংপুর","center":[89.267,25.634],"upazilas":["Badarganj","Gangachara","Kaunia","Mithapukur","Pirgachha","Pirganj","Rangpur Sadar","Taraganj"]},{"id":"thakurgaon","name":"Thakurgaon","bnName":"ঠাকুরগাঁও","center":[88.309,25.935],"upazilas":["Baliadangi","Haripur","Pirganj","Ranisankail","Thakurgaon Sadar"]}]},{"id":"sylhet","name":"Sylhet","districts":[{"id":"habiganj","name":"Habiganj","bnName":"হবিগঞ্জ","center":[91.424,24.348],"upazilas":["Ajmiriganj","Bahubal","Baniachang","Chunarughat","Habiganj Sadar","Lakhai","Madhabpur","Nabiganj","Shayestaganj"]},{"id":"maulvibazar","name":"Maulvibazar","bnName":"মৌলভীবাজার","center":[91.89,24.465],"upazilas":["Barlekha","Juri","Kamalganj","Kulaura","Moulvibazar Sadar","Rajnagar","Sreemangal"]},{"id":"sunamganj","name":"Sunamganj","bnName":"সুনামগঞ্জ","center":[91.389,24.887],"upazilas":["Bishwamvarpur","Chhatak","Derai","Dharampasha","Dowarabazar","Jagannathpur","Jamalganj","Madhyanagar","Shanthiganj","Sulla","Sunamganj Sadar","Tahirpur"]},{"id":"sylhet","name":"Sylhet","bnName":"সিলেট","center":[91.963,24.887],"upazilas":["Balaganj","Beanibazar","Bishwanath","Companiganj","Dakshin Surma","Fenchuganj","Golapganj","Gowainghat","Jointapur","Kanaighat","Nobigonj","Sylhet Sadar","Zakiganj"]}]},{"id":"mymensingh","name":"Mymensingh","districts":[{"id":"jamalpur","name":"Jamalpur","bnName":"জামালপুর","center":[89.778,24.997],"upazilas":["Baksiganj","Dewanganj","Islampur","Jamalpur Sadar","Madarganj","Melandaha","Narundi Police I.C","Sarishabari"]},{"id":"mymensingh","name":"Mymensingh","bnName":"ময়মনসিংহ","center":[90.422,24.723],"upazilas":["Bhaluka","Dhobaura","Fulbaria","Gaffargaon","Gauripur","Haluaghat","Ishwarganj","Muktagachha","Mymensingh Sadar","Nandail","Phulpur","Trishal"]},{"id":"netrokona","name":"Netrokona","bnName":"নেত্রকোণা","center":[90.786,24.888],"upazilas":["Atpara","Barhatta","Durgapur","Kalmakanda","Kendua","Khaliajuri","Madan","Mohanganj","Netrokona Sadar","Purbadhala"]},{"id":"sherpur","name":"Sherpur","bnName":"শেরপুর","center":[90.097,25.089],"upazilas":["Jhenaigati","Nakla","Nalitabari","Sherpur Sadar","Sreebardi"]}]}];

export const BANGLADESH_DISTRICTS: readonly (BangladeshDistrict & { division: string })[] =
  BANGLADESH_DIVISIONS.flatMap((division) =>
    division.districts.map((district) => ({ ...district, division: division.name })),
  );

const DISTRICT_ALIASES: Record<string, string> = {
  barisal: "barishal",
  bogra: "bogura",
  chittagong: "chattogram",
  comilla: "cumilla",
  "coxs bazar": "coxs-bazar",
  coxbazar: "coxs-bazar",
  jessore: "jashore",
  "chapai nawabganj": "nawabganj",
  chapainawabganj: "nawabganj",
  netrakona: "netrokona",
  sirajganj: "sirajgonj",
  moulvibazar: "maulvibazar",
  brahamanbaria: "brahmanbaria",
  khagrachhari: "khagrachari",
};

function normalizePlace(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Resolve a free-text city/district name to a district id, or null. */
export function resolveDistrictId(value: string): string | null {
  const normalized = normalizePlace(value);
  if (!normalized) return null;
  const compact = normalized.replace(/\s+/g, "");
  const aliased = DISTRICT_ALIASES[normalized] ?? DISTRICT_ALIASES[compact];
  const candidate = aliased ?? normalized.replace(/\s+/g, "-");
  const direct = BANGLADESH_DISTRICTS.find((district) => district.id === candidate);
  if (direct) return direct.id;
  const byName = BANGLADESH_DISTRICTS.find(
    (district) => normalizePlace(district.name) === normalized,
  );
  if (byName) return byName.id;
  const firstToken = normalized.split(" ")[0] ?? "";
  const byPrefix = BANGLADESH_DISTRICTS.find((district) => {
    const name = normalizePlace(district.name);
    return (
      normalized.startsWith(name) ||
      (firstToken.length >= 4 && name.startsWith(firstToken))
    );
  });
  return byPrefix?.id ?? null;
}

export const BANGLADESH_TOTAL_UPAZILAS = BANGLADESH_DISTRICTS.reduce(
  (total, district) => total + district.upazilas.length,
  0,
);
